/**
 * Builds an absolute URL for a tenant's storefront subdomain.
 *
 * In local dev (when ROOT_DOMAIN contains localhost):
 *   - Uses http://
 *   - Appends dev port (:3000 or process.env.PORT)
 *
 * In production/staging (ROOT_DOMAIN is serveos.tech / qa.serveos.tech):
 *   - Uses https://
 *   - No port suffix
 *
 * Fallback ROOT_DOMAIN is serveos.tech.
 */
export function buildTenantUrl(
  slug: string,
  pathAndQuery?: string,
  options?: { rootDomain?: string; port?: string | number }
): string {
  const envRoot = options?.rootDomain ?? process.env.ROOT_DOMAIN;
  const rootDomain = envRoot ?? (process.env.NODE_ENV === "development" ? "serveos.localhost" : "serveos.tech");

  const isLocalhost = rootDomain.includes("localhost") || rootDomain.startsWith("127.0.0.1");
  const protocol = isLocalhost ? "http" : "https";

  let host = `${slug}.${rootDomain}`;

  // If localhost and rootDomain doesn't already specify a port, attach port
  if (isLocalhost && !rootDomain.includes(":")) {
    const port = options?.port ?? process.env.PORT ?? "3000";
    if (port && port !== "80" && port !== 80 && port !== "443" && port !== 443) {
      host = `${host}:${port}`;
    }
  }

  if (!pathAndQuery) {
    return `${protocol}://${host}`;
  }

  const path = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  return `${protocol}://${host}${path}`;
}

/**
 * The origins the merchant dashboard is served from — the only windows a
 * storefront's theme preview accepts edits from. `app.<root>` everywhere;
 * when the platform itself runs on a local root domain (dev, the e2e suite)
 * plain localhost too, which is how those environments open the dashboard.
 */
export function dashboardOrigins(): string[] {
  const app = new URL(buildTenantUrl("app")).origin;
  const rootDomain = process.env.ROOT_DOMAIN ?? (process.env.NODE_ENV === "development" ? "serveos.localhost" : "serveos.tech");
  if (!(rootDomain.includes("localhost") || rootDomain.startsWith("127.0.0.1"))) return [app];
  const port = new URL(app).port;
  const suffix = port ? `:${port}` : "";
  return [app, `http://localhost${suffix}`, `http://127.0.0.1${suffix}`];
}
