import type { Metadata } from "next";
import { getI18n } from "@/lib/i18n/server";
import { isUnsubscribeTokenUsable } from "@/server/stock-alerts/service";
import { AccountFrame, accountTenant } from "@/app/account/AccountFrame";
import { UnsubscribeForm } from "./UnsubscribeForm";

// The link's token is in this page's URL: keep it out of Referer headers and search indexes.
export const metadata: Metadata = { referrer: "no-referrer", robots: { index: false, follow: false } };

/**
 * G9: where a back-in-stock email's unsubscribe link lands. Opening the page
 * changes nothing — the shopper presses the button — because mail scanners
 * and link previews open links too.
 */
export default async function UnsubscribePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { t } = await getI18n();
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw : "";
  const tenant = await accountTenant();
  const usable = tenant !== null && token !== "" && (await isUnsubscribeTokenUsable(tenant.id, token));
  return (
    <AccountFrame title={t("stockAlert.unsub.title")}>
      <UnsubscribeForm token={token} usable={usable} storeName={tenant?.name ?? ""} />
    </AccountFrame>
  );
}
