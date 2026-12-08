import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import { withTenant, type Tx } from "@/db/with-tenant";
import { sha256Hex } from "@/server/audit/canonical";
import { headersFingerprint } from "@/server/audit/fingerprint";
import type { AuditActorInput } from "@/server/audit/service";
import { getTenantById, isTenantServable } from "@/server/tenancy/service";
import { DomainError } from "@/shared/errors";
import { isWellFormedApiKey, resolveApiKey, touchLastUsed, type ResolvedApiKey } from "./keys";
import { clientAddress, configuredTenantRateLimit, configuredUnauthLimit, consumeBucket, peekBucket, readCappedBody } from "./limits";
import { apiIdempotencyKeys } from "./schema";
import { eq } from "drizzle-orm";
import { consumeRateLimit, configuredRateLimit, type RateLimitResult } from "./rate-limit";
import { beginIdempotent, completeIdempotent, releaseIdempotent } from "./idempotency";
import { PublicApiError } from "./errors";
import { queueApiPiiRead, type PersonalDataView } from "./pii-reads";
import type { ApiScope } from "./scopes";
import { scheduleWebhookDrain } from "@/server/webhooks/kick";

/**
 * Everything a public API handler is allowed to know. There is deliberately no
 * way to name a tenant: `withTenant` is bound to the key's tenant, and the
 * audit actor is the key.
 */
export type PublicApiContext = {
  requestId: string;
  tenantId: string;
  key: ResolvedApiKey;
  audit: AuditActorInput & { apiKeyId: string };
  withTenant<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * Store this request's Idempotency-Key response ON THE WRITE'S OWN
   * TRANSACTION (call it last inside the service's transaction, via its
   * `inTx` hook). The stored response then commits or rolls back with the
   * write, so nothing after the commit can free the key and let a retry write
   * twice. A no-op when the request carries no Idempotency-Key.
   */
  completeIdempotentInTx(tx: Tx, result: PublicApiResult): Promise<void>;
};

/**
 * `personalData`: what customer personal data this response exposes (ids and
 * field names). The wrapper records it — on the original response and on every
 * idempotent replay of it — so no handler can forget, and none takes the audit
 * chain's lock on the request path.
 */
export type PublicApiResult = { status?: number; body: unknown; personalData?: PersonalDataView };

type RouteContext<P> = { params: Promise<P> };

export type PublicApiHandler<P> = (
  ctx: PublicApiContext,
  input: { req: Request; params: P; body: unknown; url: URL },
) => Promise<PublicApiResult>;


const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,255}$/;

function json(status: number, body: unknown, headers: Record<string, string>): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function rateHeaders(r: RateLimitResult): Record<string, string> {
  return {
    "ratelimit-limit": String(r.limit),
    "ratelimit-remaining": String(r.remaining),
    "ratelimit-reset": String(r.retryAfterSeconds),
  };
}

/** Domain errors the services already throw → the public error vocabulary (spec §5). */
function mapError(e: unknown): PublicApiError {
  if (e instanceof PublicApiError) return e;
  if (e instanceof ZodError) {
    return new PublicApiError(422, "validation_failed", "The request body is invalid.", {
      issues: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  if (e instanceof DomainError) {
    switch (e.code) {
      case "quota_exceeded": return new PublicApiError(403, "quota_exceeded", e.messageFor("en"));
      case "invalid_transition": return new PublicApiError(409, "invalid_transition", e.messageFor("en"));
      case "payment_not_verified": return new PublicApiError(409, "payment_not_verified", e.messageFor("en"));
      case "order_not_found": return new PublicApiError(404, "not_found", "Order not found.");
      case "product_not_found": return new PublicApiError(404, "not_found", "Product not found.");
      default: return new PublicApiError(422, e.code, e.messageFor("en"));
    }
  }
  return new PublicApiError(500, "internal_error", "Something went wrong. Quote the request_id if you contact support.");
}

function unauthThrottled(retryAfterSeconds: number): PublicApiError {
  return new PublicApiError(429, "rate_limited", "Too many requests with an invalid API key from this address.", undefined,
    { "retry-after": String(retryAfterSeconds) });
}

async function idempotentResponseStored(tenantId: string, recordId: string): Promise<boolean> {
  const [row] = await withTenant(tenantId, (tx) => tx.select({ s: apiIdempotencyKeys.responseStatus })
    .from(apiIdempotencyKeys).where(eq(apiIdempotencyKeys.id, recordId)).limit(1));
  return Boolean(row && row.s !== null);
}

function errorBody(err: PublicApiError, requestId: string) {
  return { error: { code: err.code, message: err.message, request_id: requestId, ...(err.details ? { details: err.details } : {}) } };
}

/**
 * The one wrapper every `/api/public/v1` route goes through: request id → key
 * → tenant gate → rate limit → scope → body → idempotency → handler → error
 * mapping. A route cannot skip the scope check — it is a required argument.
 */
export function publicApiRoute<P = Record<string, string>>(
  opts: { scope: ApiScope; write?: boolean },
  handler: PublicApiHandler<P>,
): (req: Request, routeCtx: RouteContext<P>) => Promise<Response> {
  return async (req, routeCtx) => {
    const requestId = `req_${randomUUID().replace(/-/g, "")}`;
    const base: Record<string, string> = { "x-request-id": requestId };
    let tenantForRelease: string | null = null;
    let idemRecord: string | null = null;
    let completedInTx = false;
    try {
      const auth = req.headers.get("authorization") ?? "";
      const raw = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      // A well-formed key that does not resolve costs a lookup: per address,
      // only so many a minute (a malformed one is refused without a lookup).
      const wellFormed = raw !== "" && isWellFormedApiKey(raw);
      const addressBucket = `ip:${clientAddress(req.headers)}`;
      if (wellFormed) {
        const seen = await peekBucket(addressBucket, configuredUnauthLimit());
        if (!seen.allowed) throw unauthThrottled(seen.retryAfterSeconds);
      }
      const key = wellFormed ? await resolveApiKey(raw) : null;
      if (!key) {
        if (wellFormed) {
          const counted = await consumeBucket(addressBucket, configuredUnauthLimit());
          if (!counted.allowed) throw unauthThrottled(counted.retryAfterSeconds);
        }
        throw new PublicApiError(401, "invalid_api_key", "Missing or invalid API key.");
      }

      const tenant = await getTenantById(key.tenantId);
      if (!tenant || !isTenantServable(tenant)) {
        throw new PublicApiError(403, "tenant_unavailable", "This business is not currently active.");
      }

      // Per key AND per tenant: a business's keys share one tenant budget, so
      // minting more keys does not multiply what one business can send.
      const perKey = await consumeRateLimit(key.id, configuredRateLimit());
      const perTenant = await consumeBucket(`tenant:${key.tenantId}`, configuredTenantRateLimit());
      const rate = !perTenant.allowed || (perKey.allowed && perTenant.remaining < perKey.remaining) ? perTenant : perKey;
      Object.assign(base, rateHeaders(rate));
      if (!perKey.allowed || !perTenant.allowed) {
        throw new PublicApiError(429, "rate_limited", "Rate limit exceeded. Retry after the window resets.", undefined,
          { "retry-after": String(rate.retryAfterSeconds) });
      }
      await touchLastUsed(key);

      if (!key.scopes.includes(opts.scope)) {
        throw new PublicApiError(403, "insufficient_scope", `This key lacks the ${opts.scope} scope.`, { required: opts.scope });
      }

      const url = new URL(req.url);
      let body: unknown = undefined;
      let rawBody = "";
      if (opts.write) {
        rawBody = await readCappedBody(req);
        if (rawBody.trim()) {
          try { body = JSON.parse(rawBody); } catch {
            throw new PublicApiError(400, "invalid_json", "The request body is not valid JSON.");
          }
        }
        const idemKey = req.headers.get("idempotency-key");
        if (idemKey !== null) {
          if (!IDEMPOTENCY_KEY_RE.test(idemKey)) {
            throw new PublicApiError(400, "invalid_parameter", "Idempotency-Key must be 1-255 printable ASCII characters.");
          }
          const hash = sha256Hex(`${req.method} ${url.pathname}${url.search}\n${rawBody}`);
          const begun = await beginIdempotent(key.tenantId, key.id, idemKey, hash);
          if (begun.kind === "replay") {
            if (begun.personalData) {
              await queueApiPiiRead({
                tenantId: key.tenantId, apiKeyId: key.id, keyPrefix: key.prefix, requestId, view: begun.personalData,
                fingerprint: headersFingerprint(req.headers), replayed: true,
              });
            }
            return json(begun.status, begun.body, { ...base, "idempotent-replayed": "true" });
          }
          idemRecord = begun.recordId;
          tenantForRelease = key.tenantId;
        }
      }

      const ctx: PublicApiContext = {
        requestId,
        tenantId: key.tenantId,
        key,
        audit: {
          actorUserId: null, actorType: "api_key", roleKey: null, apiKeyId: key.id,
          fingerprint: headersFingerprint(req.headers),
        },
        withTenant: (fn) => withTenant(key.tenantId, fn),
        completeIdempotentInTx: async (tx, r) => {
          if (!idemRecord) return;
          await tx.update(apiIdempotencyKeys)
            .set({ responseStatus: r.status ?? 200, responseBody: r.body as Record<string, unknown>, piiView: r.personalData ?? null })
            .where(eq(apiIdempotencyKeys.id, idemRecord));
          completedInTx = true;
        },
      };
      const params = (await routeCtx?.params) ?? ({} as P);
      const result = await handler(ctx, { req, params, body, url });
      const status = result.status ?? 200;
      // Handlers whose service offers an in-transaction hook have stored the
      // response with the write already; the rest store it now.
      if (idemRecord && !completedInTx) await completeIdempotent(key.tenantId, idemRecord, status, result.body, result.personalData ?? null);
      if (result.personalData) {
        await queueApiPiiRead({
          tenantId: key.tenantId, apiKeyId: key.id, keyPrefix: key.prefix, requestId, view: result.personalData, fingerprint: ctx.audit.fingerprint,
        });
      }
      // Deliver any webhook this write queued right after the response.
      if (opts.write) scheduleWebhookDrain(key.tenantId);
      return json(status, result.body, base);
    } catch (e) {
      const err = mapError(e);
      if (idemRecord && tenantForRelease && completedInTx) {
        // The write committed and its response is stored: never release. If
        // the error came from a rolled-back transaction, the flag is stale but
        // the stored response rolled back too — check before keeping the key.
        if (!(await idempotentResponseStored(tenantForRelease, idemRecord))) completedInTx = false;
      }
      if (idemRecord && tenantForRelease && !completedInTx) {
        // A client error is a real answer and is replayed; a server error or
        // a throttle is released so the same key can be retried.
        if (err.status >= 500 || err.status === 429) await releaseIdempotent(tenantForRelease, idemRecord).catch(() => {});
        else await completeIdempotent(tenantForRelease, idemRecord, err.status, errorBody(err, requestId)).catch(() => {});
      }
      if (err.status >= 500) {
        // Name and message only — never the request, its headers or body.
        console.error(`[public-api] ${requestId} ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
      }
      return json(err.status, errorBody(err, requestId), { ...base, ...(err.headers ?? {}) });
    }
  };
}
