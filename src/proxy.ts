import { NextResponse, type NextRequest } from "next/server";
import { classifyHost, customDomainPathAllowed, isCustomDomainCandidate, type HostClass } from "./middleware-routing";
import { declaresLocaleInQuery, marketingLocaleAction, queryLocale } from "./marketing-locale";
import { FALLBACK_LOCALE, STOREFRONT_LOCALE_COOKIE, isLocale, type Locale } from "./lib/i18n";
import { getTenantDefaultLocale } from "./server/tenancy/default-locale";
import { lookupCustomDomainHost, type CustomHostMatch } from "./server/domains/host-lookup";

/** How long the proxy waits for a store's default locale before guessing. */
export const LOCALE_LOOKUP_TIMEOUT_MS = 300;
/** How long the proxy waits to learn which store a custom domain belongs to. */
export const CUSTOM_DOMAIN_LOOKUP_TIMEOUT_MS = 300;

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

/**
 * Only a page navigation needs the store's language. API routes take it from
 * the request itself (or the cookie), and a static file has none — so neither
 * is worth a database read in front of it.
 */
function rendersAPage(pathname: string): boolean {
  if (pathname.startsWith("/api/") || pathname === "/api") return false;
  if (pathname.startsWith("/_next/")) return false;
  if (pathname === "/apple-icon") return false;
  return !/\.[a-z0-9]+$/i.test(pathname);
}

/**
 * The store's default locale, or null when it cannot be had in time.
 *
 * The proxy sits in front of every storefront page, so it must never wait on
 * the database: the read races a short timer, and a slow, failed or exhausted
 * pool costs the shopper the right language (they get Arabic, the fallback),
 * never the page. The lookup goes through the app's one shared pool
 * (`@/db/client` keeps it on globalThis), not a connection of the proxy's own.
 */
async function storeDefaultLocale(slug: string): Promise<Locale | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LOCALE_LOOKUP_TIMEOUT_MS);
  });
  // `.catch` is attached to the lookup itself, so a rejection that lands after
  // the timer has already won is still handled.
  const found = getTenantDefaultLocale(slug)
    .then((value) => (isLocale(value) ? value : null))
    .catch((error: unknown) => {
      console.error("storefront locale lookup failed", { slug, error });
      return null;
    });
  try {
    return await Promise.race([found, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Which store a custom host belongs to (spec D5): a match, null for "not a
 * custom domain", or "unavailable" when the database did not answer in time.
 * Unlike the locale, there is no safe guess here — serving marketing or the
 * wrong store on a merchant's domain is worse than a brief 503.
 */
async function customHost(host: string): Promise<CustomHostMatch | null | "unavailable"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"unavailable">((resolve) => {
    timer = setTimeout(() => resolve("unavailable"), CUSTOM_DOMAIN_LOOKUP_TIMEOUT_MS);
  });
  const found = lookupCustomDomainHost(host).catch((error: unknown) => {
    console.error("custom domain lookup failed", { host, error });
    return "unavailable" as const;
  });
  try {
    return await Promise.race([found, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

function isHttps(req: NextRequest): boolean {
  return req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
}

export async function proxy(req: NextRequest) {
  const root = process.env.ROOT_DOMAIN ?? "serveos.localhost";
  const host = req.headers.get("host") ?? root;
  let cls: HostClass = classifyHost(host, root);

  // A host outside the platform's own may be a store's custom domain. Only the
  // storefront ever serves there, and only on its allowlisted paths (spec D4);
  // the store comes from the database, never from the request.
  if (cls.surface === "marketing" && isCustomDomainCandidate(host, root)) {
    const match = await customHost(host);
    if (match === "unavailable") {
      return new NextResponse("Service temporarily unavailable", {
        status: 503,
        headers: { "retry-after": "5", "cache-control": "no-store" },
      });
    }
    if (match) {
      if (match.isAlias) {
        // Built from the stored primary host; the request supplies only the
        // path, so `//elsewhere` stays a path on the primary — not an open redirect.
        return NextResponse.redirect(`https://${match.primary}${req.nextUrl.pathname}${req.nextUrl.search}`, 308);
      }
      if (!customDomainPathAllowed(req.nextUrl.pathname)) {
        return new NextResponse("Not found", { status: 404, headers: { "cache-control": "no-store" } });
      }
      cls = { surface: "storefront", slug: match.slug };
    }
  }

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-surface", cls.surface);
  if (cls.surface === "storefront") {
    requestHeaders.set("x-tenant-slug", cls.slug);
  } else {
    // Prevent a client from spoofing x-tenant-slug on non-storefront hosts.
    requestHeaders.delete("x-tenant-slug");
  }
  // Same reasoning: only this function may declare the locale.
  requestHeaders.delete("x-locale");

  // The storefront's language: the shopper's cookie when it names a supported
  // locale; otherwise, for a page navigation, the store's `defaultLocale` —
  // which is then written back as that cookie, so each shopper costs ONE
  // lookup, not one per request.
  let rememberLocale: Locale | null = null;
  if (cls.surface === "storefront") {
    const cookie = req.cookies.get(STOREFRONT_LOCALE_COOKIE)?.value;
    if (isLocale(cookie)) {
      requestHeaders.set("x-locale", cookie);
    } else if (rendersAPage(req.nextUrl.pathname)) {
      const storeDefault = await storeDefaultLocale(cls.slug);
      requestHeaders.set("x-locale", storeDefault ?? FALLBACK_LOCALE);
      // Only a real answer is remembered. A timeout or an unknown store is a
      // guess, and pinning a guess for a year would outlive the blip.
      rememberLocale = storeDefault;
    }
  }

  if (cls.surface === "marketing") {
    const action = marketingLocaleAction(req.nextUrl.pathname);

    if (action.kind === "redirect") {
      const url = req.nextUrl.clone();
      url.pathname = action.pathname;
      return NextResponse.redirect(url);
    }

    if (action.kind === "rewrite") {
      requestHeaders.set("x-locale", action.locale);
      const url = req.nextUrl.clone();
      url.pathname = action.pathname;
      return NextResponse.rewrite(url, { request: { headers: requestHeaders } });
    }

    if (action.kind === "pass") {
      requestHeaders.set("x-locale", action.locale);
    }

    // /subscribe falls through the allowlist deliberately, but it is still a
    // marketing page and it carries its locale in ?lang. Declaring it here is
    // what gives the ROOT layout the right dir/lang on a direct load — without
    // it, an Arabic enquiry form renders inside an LTR, lang="en" document.
    if (action.kind === "none" && declaresLocaleInQuery(req.nextUrl.pathname)) {
      requestHeaders.set("x-locale", queryLocale(req.nextUrl.searchParams.get("lang")));
    }
  }

  const res = NextResponse.next({ request: { headers: requestHeaders } });
  if (rememberLocale) {
    res.cookies.set(STOREFRONT_LOCALE_COOKIE, rememberLocale, {
      path: "/",
      maxAge: ONE_YEAR_SECONDS,
      sameSite: "lax",
      // Secure wherever the storefront is served over TLS — i.e. everywhere
      // but plain-http local development, where a Secure cookie is dropped.
      secure: isHttps(req),
      // Not HttpOnly: the header language switch reads and rewrites it.
      httpOnly: false,
    });
  }
  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|sw.js).*)"],
};
