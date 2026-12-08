import type { DomainProvider, OwnershipChallenge, ProviderConfig, ProviderDomain } from "./provider";
import { DomainProviderError, DomainTakenError, ProviderRejectedDomainError } from "./errors";

/**
 * Vercel's project-domain API (spec D10). Endpoints, from Vercel's REST docs:
 *   add     POST   /v10/projects/{idOrName}/domains
 *   get     GET    /v9/projects/{idOrName}/domains/{domain}
 *   verify  POST   /v9/projects/{idOrName}/domains/{domain}/verify
 *   config  GET    /v6/domains/{domain}/config?projectIdOrName=…
 *   remove  DELETE /v9/projects/{idOrName}/domains/{domain}
 *
 * Every HTTP exchange goes through the injected transport, so tests never
 * reach the network and nothing here holds the token.
 */
export type VercelRequest = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
};
export type VercelResponse = { status: number; body: unknown };
export type VercelTransport = (req: VercelRequest) => Promise<VercelResponse>;

const API = "https://api.vercel.com";
const TIMEOUT_MS = 10_000;

/** The production transport. The token lives only in this closure. */
export function fetchTransport(token: string, fetchImpl: typeof fetch = fetch): VercelTransport {
  return async ({ method, path, query, body }) => {
    const qs = query && Object.keys(query).length > 0 ? `?${new URLSearchParams(query)}` : "";
    let res: Response;
    try {
      res = await fetchImpl(`${API}${path}${qs}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
      });
    } catch {
      throw new DomainProviderError(method === "GET" ? "read" : "write", null);
    }
    const text = await res.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed };
  };
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const errorCode = (body: unknown): string | null => {
  const code = asObj(asObj(body).error).code;
  return typeof code === "string" ? code : null;
};

function toChallenges(v: unknown): OwnershipChallenge[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((c) => {
    const o = asObj(c);
    return typeof o.domain === "string" && typeof o.value === "string"
      ? [{ type: String(o.type ?? "TXT"), domain: o.domain, value: o.value, reason: String(o.reason ?? "") }]
      : [];
  });
}

function toDomain(body: unknown, fallbackName: string): ProviderDomain {
  const o = asObj(body);
  const name = typeof o.name === "string" ? o.name : fallbackName;
  const verified = o.verified === true;
  return {
    name,
    apexName: typeof o.apexName === "string" ? o.apexName : name,
    verified,
    verification: verified ? [] : toChallenges(o.verification),
  };
}

function ranked(v: unknown): unknown[] {
  if (!Array.isArray(v)) return [];
  return [...v]
    .map(asObj)
    .sort((a, b) => Number(a.rank ?? Infinity) - Number(b.rank ?? Infinity))
    .map((o) => o.value);
}

export class VercelDomainProvider implements DomainProvider {
  readonly key = "vercel" as const;

  constructor(
    private readonly transport: VercelTransport,
    private readonly opts: { projectId: string; teamId?: string },
  ) {}

  private get scope(): Record<string, string> {
    return this.opts.teamId ? { teamId: this.opts.teamId } : {};
  }

  private domainPath(name: string): string {
    return `/v9/projects/${encodeURIComponent(this.opts.projectId)}/domains/${encodeURIComponent(name)}`;
  }

  private async get(name: string): Promise<ProviderDomain | null> {
    const res = await this.transport({ method: "GET", path: this.domainPath(name), query: this.scope });
    if (res.status === 404) return null;
    if (res.status !== 200) throw new DomainProviderError("read", res.status);
    return toDomain(res.body, name);
  }

  async add(name: string, opts?: { redirectTo?: string }): Promise<ProviderDomain> {
    const body: Obj = { name };
    if (opts?.redirectTo) Object.assign(body, { redirect: opts.redirectTo, redirectStatusCode: 308 });
    const res = await this.transport({
      method: "POST", path: `/v10/projects/${encodeURIComponent(this.opts.projectId)}/domains`, query: this.scope, body,
    });
    if (res.status === 200 || res.status === 201) return toDomain(res.body, name);
    if (res.status === 409) {
      // 409 covers both "already on this project" (an earlier add that we
      // failed to record — idempotent) and "on another project" (taken).
      const mine = await this.get(name);
      if (mine) return mine;
      throw new DomainTakenError(name);
    }
    if (res.status === 400) throw new ProviderRejectedDomainError(name);
    // 403 is documented both as "no access to the domain" and as a token
    // without permission; the second is ours to fix, so it is not called "taken".
    throw new DomainProviderError("add", res.status);
  }

  async verify(name: string): Promise<ProviderDomain> {
    const res = await this.transport({ method: "POST", path: `${this.domainPath(name)}/verify`, query: this.scope });
    if (res.status === 200) return toDomain(res.body, name);
    if (res.status === 400 && errorCode(res.body) !== "domain_does_not_exist") {
      // missing_txt_record, incorrect_txt_record, … — "not yet", with the
      // challenge still outstanding. Read it so the owner sees what to add.
      const current = await this.get(name);
      if (current) return { ...current, verified: false };
    }
    throw new DomainProviderError("verify", res.status);
  }

  async config(name: string): Promise<ProviderConfig> {
    const res = await this.transport({
      method: "GET", path: `/v6/domains/${encodeURIComponent(name)}/config`,
      query: { ...this.scope, projectIdOrName: this.opts.projectId },
    });
    if (res.status !== 200) throw new DomainProviderError("config", res.status);
    const o = asObj(res.body);
    return {
      misconfigured: o.misconfigured !== false,
      recommendedIPv4: ranked(o.recommendedIPv4).flatMap((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])),
      recommendedCNAME: ranked(o.recommendedCNAME).filter((v): v is string => typeof v === "string"),
    };
  }

  async remove(name: string): Promise<void> {
    const res = await this.transport({ method: "DELETE", path: this.domainPath(name), query: this.scope });
    if (res.status === 200 || res.status === 204 || res.status === 404) return;
    throw new DomainProviderError("remove", res.status);
  }
}
