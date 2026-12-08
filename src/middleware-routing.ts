export type HostClass =
  | { surface: "dashboard" }
  | { surface: "admin" }
  | { surface: "marketing" }
  | { surface: "storefront"; slug: string };

export function classifyHost(host: string, rootDomain: string): HostClass {
  const h = host.split(":")[0].toLowerCase();
  if (h === `app.${rootDomain}`) return { surface: "dashboard" };
  if (h === `admin.${rootDomain}`) return { surface: "admin" };
  if (h === rootDomain || h === `www.${rootDomain}`) return { surface: "marketing" };
  const sub = h.endsWith(`.${rootDomain}`) ? h.slice(0, -(`.${rootDomain}`.length)) : null;
  if (sub && !sub.includes(".")) return { surface: "storefront", slug: sub };
  return { surface: "marketing" };
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Could this host be a store's custom domain (spec D5)? Only then does the
 * proxy spend a lookup on it. The platform's own hosts, local development
 * hosts, IP literals, single labels and Vercel deployment URLs keep today's
 * routing exactly, with no database read.
 */
export function isCustomDomainCandidate(host: string, rootDomain: string): boolean {
  const h = host.split(":")[0].toLowerCase().replace(/\.$/, "");
  if (!h.includes(".") || h.startsWith("[") || IPV4.test(h)) return false;
  if (h === rootDomain || h.endsWith(`.${rootDomain}`)) return false;
  if (h === "localhost" || h.endsWith(".localhost")) return false;
  if (h.endsWith(".vercel.app")) return false;
  return true;
}

/**
 * The only paths a custom domain serves (spec D4): the storefront's pages,
 * the APIs those pages call, the PWA files and static assets. Anything else —
 * dashboard, admin, staff login, sign-up, marketing, every other API — is a
 * 404 there, so a merchant's domain can never host a platform login form or
 * receive a staff session.
 */
const CUSTOM_DOMAIN_PATHS: RegExp[] = [
  /^\/$/,
  /^\/checkout\/?$/,
  /^\/order\/[^/]+\/?$/,
  /^\/account(?:\/[a-z-]+)?\/?$/,
  /^\/api\/orders(?:\/[^/]+(?:\/(?:status|cancel))?)?\/?$/,
  /^\/api\/(?:payment-proof|prescriptions|delivery-areas|menu|health)\/?$/,
  /^\/(?:manifest\.webmanifest|apple-icon|icon\.svg|favicon\.ico|sw\.js)$/,
  /^\/_next\//,
  /^\/icons\/[^/]+\.(?:png|svg|ico|webp)$/,
];

export function customDomainPathAllowed(pathname: string): boolean {
  return CUSTOM_DOMAIN_PATHS.some((re) => re.test(pathname));
}
