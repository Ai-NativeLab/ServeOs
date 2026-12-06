import type { Metadata } from "next";
import { isEmailVerificationTokenUsable } from "@/server/customers";
import { getI18n } from "@/lib/i18n/server";
import { AccountFrame, accountTenant } from "../AccountFrame";
import { VerifyEmailForm } from "./VerifyEmailForm";

// The link's token is in this page's URL: keep it out of Referer headers and search indexes.
export const metadata: Metadata = { referrer: "no-referrer", robots: { index: false, follow: false } };

/**
 * Where a confirmation link lands. Opening the page confirms nothing — the
 * customer presses a button — because mail scanners and link previews open
 * links too.
 */
export default async function VerifyEmailPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { t } = await getI18n();
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw : "";
  const tenant = await accountTenant();
  const usable = tenant !== null && token !== "" && (await isEmailVerificationTokenUsable(tenant.id, token));

  return (
    <AccountFrame title={t("account.verify.title")}>
      <VerifyEmailForm token={token} usable={usable} />
    </AccountFrame>
  );
}
