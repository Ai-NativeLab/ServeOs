"use client";
import { useEffect } from "react";
import { saveCart, type CartLine } from "../../_components/cart";
import { useI18n } from "@/lib/i18n/client";
import { RESTORE_SESSION_KEY } from "../restore-session";

/**
 * Refills the browser's cart and saved details from a missed order's link
 * (G5, #228), remembers the link's token for this tab so the order placed
 * from it marks the missed order recovered, and continues to the checkout.
 */
export function RestoreCart({ token, branchId, lines, customer }: {
  token: string;
  branchId: string;
  lines: CartLine[];
  customer: { name: string; phone: string; address: string };
}) {
  const { t } = useI18n();
  useEffect(() => {
    try {
      saveCart({ branchId, lines });
      const raw = window.localStorage.getItem("serveos.customer");
      const saved = raw ? (JSON.parse(raw) as Record<string, string>) : {};
      window.localStorage.setItem("serveos.customer", JSON.stringify({ ...saved, ...customer }));
      window.sessionStorage.setItem(RESTORE_SESSION_KEY, token);
    } catch { /* best-effort: the checkout still works without it */ }
    window.location.replace(`/checkout?branch=${encodeURIComponent(branchId)}`);
  }, [token, branchId, lines, customer]);
  return <p className="mt-6 text-sm text-muted-foreground">{t("restore.restoring")}</p>;
}
