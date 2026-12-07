import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import { withTenant, type Tx } from "@/db/with-tenant";
import { sha256Hex } from "@/server/audit/canonical";
import { headersFingerprint } from "@/server/audit/fingerprint";
import type { AuditActorInput } from "@/server/audit/service";
import { getTenantById, isTenantServable } from "@/server/tenancy/service";
import { DomainError } from "@/shared/errors";
import { resolveApiKey, touchLastUsed, type ResolvedApiKey } from "./keys";
import { consumeRateLimit, configuredRateLimit, type RateLimitResult } from "./rate-limit";
import { beginIdempotent, completeIdempotent, releaseIdempotent } from "./idempotency";
import { PublicApiError } from "./errors";
import type { ApiScope } from "./scopes";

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
};

export type PublicApiResult = { status?: number; body: unknown };

type RouteContext<P> = { params: Promise<P> };

export type PublicApiHandler<P> = (
  ctx: PublicApiContext,
  input: { req: Request; params: P; body: unknown; url: URL },
) => Promise<PublicApiResult>;

/** Post-commit hook for writes (the webhook delivery kick). Registered by the
 *  webhooks module so this module does not import it. */
let afterWriteHook: ((tenantId: string) => void) | null = null;
export function onPublicApiWrite(fn: ((tenantId: string) => void) | null): void {
  afterWriteHook = fn;
}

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
    try {
      const auth = req.headers.get("authorization") ?? "";
      const raw = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const key = raw ? await resolveApiKey(raw) : null;
      if (!key) throw new PublicApiError(401, "invalid_api_key", "Missing or invalid API key.");

      const tenant = await getTenantById(key.tenantId);
      if (!tenant || !isTenantServable(tenant)) {
        throw new PublicApiError(403, "tenant_unavailable", "This business is not currently active.");
      }

      const rate = await consumeRateLimit(key.id, configuredRateLimit());
      Object.assign(base, rateHeaders(rate));
      if (!rate.allowed) {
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
        rawBody = await req.text();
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
      };
      const params = (await routeCtx?.params) ?? ({} as P);
      const result = await handler(ctx, { req, params, body, url });
      const status = result.status ?? 200;
      if (idemRecord) await completeIdempotent(key.tenantId, idemRecord, status, result.body);
      if (opts.write) afterWriteHook?.(key.tenantId);
      return json(status, result.body, base);
    } catch (e) {
      const err = mapError(e);
      if (idemRecord && tenantForRelease) {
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
