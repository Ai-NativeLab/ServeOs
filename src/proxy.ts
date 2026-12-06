import { NextResponse, type NextRequest } from "next/server";
import { classifyHost } from "./middleware-routing";
import { declaresLocaleInQuery, marketingLocaleAction, queryLocale } from "./marketing-locale";
import { resolveStorefrontLocale, STOREFRONT_LOCALE_COOKIE, isLocale } from "./lib/i18n";
import { getTenantDefaultLocale } from "./server/tenancy/default-locale";

/**
 * The storefront's language: the shopper's cookie when it names a supported
 * locale, otherwise the store's `defaultLocale`. The lookup is skipped when
 * the cookie already decides, and a failed lookup degrades to English — the
 * proxy sits in front of every storefront request, so a database hiccup here
 * must cost a shopper the right language, never the page.
 */
async function storefrontLocale(req: NextRequest, slug: string) {
  const cookie = req.cookies.get(STOREFRONT_LOCALE_COOKIE)?.value;
  if (isLocale(cookie)) return cookie;
  try {
    return resolveStorefrontLocale(cookie, await getTenantDefaultLocale(slug));
  } catch (error) {
    console.error("storefront locale lookup failed", { slug, error });
    return resolveStorefrontLocale(cookie, null);
  }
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

  if (cls.surface === "storefront") {
    requestHeaders.set("x-locale", await storefrontLocale(req, cls.slug));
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

  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|sw.js).*)"],
};
