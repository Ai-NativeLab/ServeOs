import { getI18n } from "@/lib/i18n/server";
import { AccountFrame } from "../AccountFrame";
import { ForgotPasswordForm } from "./ForgotPasswordForm";

/** "Forgot your password?" — the customer asks for a reset link by email. */
export default async function ForgotPasswordPage() {
  const { t } = await getI18n();
  return (
    <AccountFrame title={t("account.forgot.title")} intro={t("account.forgot.intro")}>
      <ForgotPasswordForm />
    </AccountFrame>
  );
}
