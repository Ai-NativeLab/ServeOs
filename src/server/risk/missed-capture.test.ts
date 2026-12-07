import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { captureMissedOrder } from "@/server/missed-orders/capture";
import { missedOrders } from "@/server/missed-orders/schema";
import { drainMissedOrderFollowUps, grantFollowUpPermit, type FollowUpSender } from "@/server/missed-orders/follow-up";
import { seedProtectionStore } from "./test-helpers";

const capture = (branchId: string, productId: string, reason: Parameters<typeof captureMissedOrder>[1]["reason"]) => ({
  branchId, customerName: "Mona", phone: "01012345678", cart: [{ productId, quantity: 1, selectedOptionIds: [] }],
  reason, reasonDetail: "x", sessionId: "s-protect", ip: "10.0.0.9",
});

describe("missed orders refused by the store's protection rules (G6)", () => {
  it("are kept even when the phone already ordered today — a limit refusal means it did", async () => {
    const { t, branch, pie, order } = await seedProtectionStore("mc-ordered");
    await placeOrder(t.id, order());
    for (const reason of ["phone_limit", "blocked_phone", "phone_unconfirmed", "bot_suspected"] as const) {
      const r = await captureMissedOrder(t.id, { ...capture(branch.id, pie.id, reason), sessionId: `s-${reason}` });
      expect(r.status).toBe("captured");
    }
    const rows = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(rows.map((r) => r.reason).sort()).toEqual(["blocked_phone", "bot_suspected", "phone_limit", "phone_unconfirmed"]);
  });

  it("an ordinary refusal for a phone that ordered today is still skipped, as before", async () => {
    const { t, branch, pie, order } = await seedProtectionStore("mc-ordinary");
    await placeOrder(t.id, order());
    expect(await captureMissedOrder(t.id, capture(branch.id, pie.id, "refused"))).toEqual({ status: "skipped", reason: "ordered" });
  });
});

describe("refused attempts never get a WhatsApp follow-up (review fix)", () => {
  const restoreUrl = (slug: string, token: string) => `https://${slug}.example/checkout/restore?t=${token}`;
  const PROTECTION = ["blocked_phone", "phone_limit", "phone_unconfirmed", "bot_suspected"] as const;

  it("the follow-up drain leaves every protection refusal alone, even with the shopper's consent", async () => {
    const { t, branch, pie } = await seedProtectionStore("mc-fu-drain");
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const [i, reason] of PROTECTION.entries()) {
      await captureMissedOrder(t.id, { ...capture(branch.id, pie.id, reason), phone: `0101234567${i}`, sessionId: `s-fu-${reason}`, whatsappConsent: true, now: past });
    }
    const sent: string[] = [];
    const sender: FollowUpSender = { availability: async () => "ready", send: async (p) => { sent.push(p.missedOrderId); return "wamid"; } };
    const result = await drainMissedOrderFollowUps(sender, { restoreUrl });
    expect(sent).toHaveLength(0);
    expect(result.sent).toBe(0);
  });

  it("the sender's permit is refused for a protection refusal", async () => {
    const sender: FollowUpSender = { availability: async () => "ready", send: async () => "wamid" };
    for (const reason of PROTECTION) {
      const grant = await grantFollowUpPermit(sender, "00000000-0000-4000-8000-000000000001",
        { id: "m", reason, whatsappConsent: true, sessionId: "s", consentSessionId: "s" }, "201012345678");
      expect(grant).toEqual({ refused: "protection_refusal" });
    }
  });

  it("a request refused as a bot never records WhatsApp consent", async () => {
    const { t, branch, pie } = await seedProtectionStore("mc-fu-bot");
    await captureMissedOrder(t.id, { ...capture(branch.id, pie.id, "bot_suspected"), whatsappConsent: true });
    const [row] = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(row.whatsappConsent).toBe(false);
    expect(row.consentSessionId).toBeNull();
    expect(row.followUpDueAt).toBeNull();
  });

  it("a later page snapshot from the same session does not turn a refusal into a follow-up", async () => {
    const { t, branch, pie } = await seedProtectionStore("mc-fu-launder");
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await captureMissedOrder(t.id, { ...capture(branch.id, pie.id, "blocked_phone"), now: past });
    await captureMissedOrder(t.id, { ...capture(branch.id, pie.id, "abandoned"), whatsappConsent: true, now: past });
    const [row] = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(row.reason).toBe("blocked_phone");
    const sender: FollowUpSender = { availability: async () => "ready", send: async () => { throw new Error("must not send"); } };
    expect((await drainMissedOrderFollowUps(sender, { restoreUrl })).failed).toBe(0);
  });
});
