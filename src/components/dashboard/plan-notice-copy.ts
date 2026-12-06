import type { PlanNotice } from "@/server/entitlements";

export type PlanNoticeCopy = { tone: "warning" | "critical"; title: string; body: string; cta: string };

const dateLabel = (d: Date) =>
  d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

const NOUN = { orders: "orders", messages: "WhatsApp messages" } as const;

/** What stops once a cap and its grace band are used up — the merchant-side
 *  consequence. Shoppers are never refused (see ordering/service.ts). */
const CONSEQUENCE = {
  orders: "you can't add products, branches or staff until next month or until you upgrade. Customers can still order.",
  messages: "order-status messages stop and new WhatsApp chats get a link to your online store instead of the ordering bot.",
} as const;

/**
 * The words for a plan notice. Pure, so the wording is unit-tested and the
 * banner component only lays it out. English, like the rest of the dashboard.
 */
export function planNoticeCopy(notice: PlanNotice): PlanNoticeCopy {
  if (notice.kind === "plan_lapsed") {
    const title = notice.reason === "trial_ended"
      ? `Your ${notice.planName} trial has ended`
      : notice.reason === "canceled"
        ? `Your ${notice.planName} plan was canceled`
        : `Your ${notice.planName} plan is paused — payment not received`;
    return {
      tone: "critical",
      title,
      body: `Your store is still open and taking orders, on the Free plan's limits. Subscribe to get ${notice.planName} back.`,
      cta: "Choose a plan",
    };
  }
  if (notice.kind === "payment_overdue") {
    return {
      tone: "warning",
      title: `Your ${notice.planName} payment is overdue`,
      body: `You keep ${notice.planName} until ${dateLabel(notice.graceEndsAt)}. After that your store carries on with the Free plan's limits.`,
      cta: "Renew now",
    };
  }
  const noun = NOUN[notice.metric];
  const title = `${notice.used.toLocaleString("en")} of ${notice.limit.toLocaleString("en")} ${noun} used this month`;
  if (notice.state === "exceeded") {
    return { tone: "critical", title, body: `You've used your plan's allowance and the extra on top of it, so ${CONSEQUENCE[notice.metric]}`, cta: "Upgrade plan" };
  }
  if (notice.state === "grace") {
    return {
      tone: "warning", title,
      body: `You've reached your plan's limit. You have an extra allowance up to ${notice.graceLimit.toLocaleString("en")}; past that, ${CONSEQUENCE[notice.metric]}`,
      cta: "Upgrade plan",
    };
  }
  return { tone: "warning", title, body: "You're close to your plan's monthly limit. Upgrade before you reach it.", cta: "Upgrade plan" };
}
