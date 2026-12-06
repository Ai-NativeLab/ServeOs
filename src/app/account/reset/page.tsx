import type { Metadata } from "next";
import { isPasswordResetTokenUsable } from "@/server/customers";
import { getI18n } from "@/lib/i18n/server";
import { AccountFrame, accountTenant } from "../AccountFrame";
import { ResetPasswordForm } from "./ResetPasswordForm";

// The link's token is in this page's URL. It must not travel onward in a
// Referer header, and the page has no business in a search index.
export const metadata: Metadata = { referrer: "no-referrer", robots: { index: false, follow: false } };

/** Where a reset link lands: choose a new password, or learn the link is spent. */
export default async function ResetPasswordPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { t } = await getI18n();
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw : "";
  const tenant = await accountTenant();
  const usable = tenant !== null && token !== "" && (await isPasswordResetTokenUsable(tenant.id, token));

  return (
    <AccountFrame title={t("account.reset.title")}>
      <ResetPasswordForm token={token} usable={usable} />
    </AccountFrame>
  );
}
