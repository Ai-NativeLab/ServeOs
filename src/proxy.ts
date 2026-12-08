import { NextResponse, type NextRequest } from "next/server";
import { classifyHost } from "./middleware-routing";
import { declaresLocaleInQuery, marketingLocaleAction, queryLocale } from "./marketing-locale";
import { FALLBACK_LOCALE, STOREFRONT_LOCALE_COOKIE, isLocale, type Locale } from "./lib/i18n";
import { getTenantDefaultLocale } from "./server/tenancy/default-locale";
import { VISITOR_COOKIE, VISITOR_MAX_AGE_SECONDS, parseVisitorId } from "./lib/tracking/visitor";
import { CONSENT_COOKIE, parseConsent } from "./lib/tracking/consent";
import { FUNNEL_SESSION_COOKIE, sessionCookieOptions } from "./server/funnel/session";

/** How long the proxy waits for a store's default locale before guessing. */
export const LOCALE_LOOKUP_TIMEOUT_MS = 300;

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

function isHttps(req: NextRequest): boolean {
  return req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
}

export async function proxy(req: NextRequest) {
  const root = process.env.ROOT_DOMAIN ?? "serveos.localhost";
  const host = req.headers.get("host") ?? root;
  const cls = classifyHost(host, root);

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

  // G14 / D16: the first-party visitor id and the funnel session are issued
  // WITH the server-rendered storefront page, so the page's funnel token is
  // bound to the visitor and its first beacons share one session. Only this
  // function may declare them to the page.
  requestHeaders.delete("x-serveos-vid");
  requestHeaders.delete("x-serveos-fsid");
  let issueVisitor: string | null = null;
  let session: string | null = null;
  if (cls.surface === "storefront" && rendersAPage(req.nextUrl.pathname)) {
    const known = parseVisitorId(req.cookies.get(VISITOR_COOKIE)?.value);
    const visitor = known ?? crypto.randomUUID();
    if (!known) issueVisitor = visitor;
    requestHeaders.set("x-serveos-vid", visitor);
    // An explicit decline stops funnel recording: no session for that browser.
    if (parseConsent(req.cookies.get(CONSENT_COOKIE)?.value) !== "denied") {
      session = parseVisitorId(req.cookies.get(FUNNEL_SESSION_COOKIE)?.value) ?? crypto.randomUUID();
      requestHeaders.set("x-serveos-fsid", session);
    }
  }

  // The storefront's language: the shopper's cookie when it names a supported
  // locale; otherwise, for a page navigation, the store's `defaultLocale` —
  // which is then written back as that cookie, so each shopper costs ONE
  // lookup, not one per request.
  let rememberLocale: Locale | null = null;
  if (cls.surface === "storefront") {
    const cookie = req.cookies.get(STOREFRONT_LOCALE_COOKIE)?.value;
    // G2: `?lang=ar|en` is how a crawler (which keeps no cookie) reaches each
    // language — the hreflang alternates point at it. It wins for THIS
    // request; it becomes the shopper's language only when they have none
    // yet, so a shared link never overrides a choice already made.
    const requested = req.nextUrl.searchParams.get("lang");
    if (isLocale(requested)) {
      requestHeaders.set("x-locale", requested);
      if (!isLocale(cookie) && rendersAPage(req.nextUrl.pathname)) rememberLocale = requested;
    } else if (isLocale(cookie)) {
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
  if (issueVisitor) {
    // Readable by the storefront script (`ensureVisitorId`), exactly as D16 sets it.
    res.cookies.set(VISITOR_COOKIE, issueVisitor, { path: "/", maxAge: VISITOR_MAX_AGE_SECONDS, sameSite: "lax", secure: isHttps(req), httpOnly: false });
  }
  // 30 minutes past the last page or beacon (the beacon refreshes it too).
  if (session) res.cookies.set(FUNNEL_SESSION_COOKIE, session, sessionCookieOptions(isHttps(req)));
  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|sw.js).*)"],
};
