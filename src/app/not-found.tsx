import Link from "next/link";
import { headers } from "next/headers";
import { createI18n } from "@/lib/i18n";

/**
 * The app-wide 404.
 *
 * On a storefront it is the store's page: in the shopper's language (the proxy
 * declares `x-locale` for every storefront page path, found or not), with a
 * way back to the store. Everywhere else it is the same plain platform 404
 * Next rendered by default.
 */
export default async function NotFound() {
  const h = await headers();
  if (h.get("x-surface") === "storefront") {
    const { t } = createI18n(h.get("x-locale") === "ar" ? "ar" : "en");
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6 text-center">
        <div>
          <h1 className="font-display text-2xl font-extrabold text-ink">{t("notFound.title")}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t("notFound.body")}</p>
          <Link
            href="/"
            className="mt-5 inline-flex min-h-11 items-center rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary/90"
          >
            {t("common.backToStore")}
          </Link>
        </div>
      </main>
    );
  }
  return (
    <main className="grid min-h-screen place-items-center bg-background p-6 text-center">
      <div>
        <h1 className="font-display text-3xl font-extrabold text-ink">404</h1>
        <p className="mt-2 text-sm text-muted-foreground">This page could not be found.</p>
      </div>
    </main>
  );
}
