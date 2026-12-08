import type { DomainProvider } from "./provider";
import { FakeDomainProvider } from "./fake-provider";
import { VercelDomainProvider, fetchTransport } from "./vercel-provider";

let fakeSingleton: FakeDomainProvider | null = null;

/**
 * The provider for this environment (spec D10), or null when none is
 * configured — the dashboard then says custom domains are unavailable here.
 *
 *   DOMAIN_PROVIDER=fake                         → in-memory fake (local dev), auto-verifies
 *   VERCEL_DOMAINS_TOKEN + VERCEL_DOMAINS_PROJECT_ID → Vercel (VERCEL_DOMAINS_TEAM_ID optional)
 *
 * The token is read here and handed straight to the transport's closure; it
 * is never logged, returned or put on an error.
 */
export function activeDomainProvider(env: Record<string, string | undefined> = process.env): DomainProvider | null {
  if (env.DOMAIN_PROVIDER === "fake") {
    fakeSingleton ??= new FakeDomainProvider({ autoConfigure: true });
    return fakeSingleton;
  }
  const token = env.VERCEL_DOMAINS_TOKEN;
  const projectId = env.VERCEL_DOMAINS_PROJECT_ID;
  if (!token || !projectId) return null;
  return new VercelDomainProvider(fetchTransport(token), {
    projectId,
    ...(env.VERCEL_DOMAINS_TEAM_ID ? { teamId: env.VERCEL_DOMAINS_TEAM_ID } : {}),
  });
}
