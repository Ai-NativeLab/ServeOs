import type { Metadata } from "next";
import Link from "next/link";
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
    <AccountFrame title={t("account.reset.title")} intro={usable ? t("account.reset.intro") : undefined}>
      {usable ? (
        <ResetPasswordForm token={token} />
      ) : (
        <div className="mt-4 space-y-4 text-center">
          <p role="alert" className="text-sm text-status-danger-fg">{t("account.reset.invalid")}</p>
          <Link href="/account/forgot" className="inline-block rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">
            {t("account.reset.requestAnother")}
          </Link>
        </div>
      )}
    </AccountFrame>
  );
}
