import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { users } from "@/server/auth/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { setMissedOrderFollowUpMinutes } from "@/server/tenancy/settings";
import { missedOrders } from "./schema";
import { captureMissedOrder } from "./capture";
import { convertMissedOrder, createRestoreLinkToken, findByRestoreToken } from "./service";
import { drainMissedOrderFollowUps, notConnectedSender, isFollowUpPermit, type FollowUpSender } from "./follow-up";

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true });
  const cat = await createCategory(t.id, { nameEn: "P", nameAr: "ب" });
  const pie = await createProduct(t.id, { nameEn: "Pie", nameAr: "فطيرة", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, pie.id, { isPublished: true });
  const [staff] = await db.insert(users).values({ tenantId: t.id, name: "Staff", email: `s-${slug}@x.com`, status: "active" }).returning();
  const audit = { fingerprint: emptyFingerprint(), actorUserId: staff.id, actorType: "user" as const };
  return { t, branch, pie, audit };
}
const capture = (tenantId: string, branchId: string, productId: string, over: Record<string, unknown> = {}) =>
  captureMissedOrder(tenantId, {
    branchId, customerName: "Mona", phone: "01012345678", reason: "refused", reasonDetail: "minimum_order_not_met",
    cart: [{ productId, quantity: 2, selectedOptionIds: [], nameEn: "Pie", nameAr: "فطيرة", unitPrice: 100 }],
    formValues: { fulfillmentType: "pickup", answers: [{ key: "phone2", labelEn: "Second phone", labelAr: "رقم آخر", value: "01112345678" }] },
    source: { locale: "ar" }, sessionId: "s", ip: "10.0.0.2", ...over,
  }) as Promise<{ status: "captured"; id: string }>;
const actions = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)))).map((r) => r.action);

describe("cart restore link", () => {
  it("a cart link finds the record until it is converted", async () => {
    const { t, branch, pie, audit } = await setup("mo-restore");
    const { id } = await capture(t.id, branch.id, pie.id);
    const token = await createRestoreLinkToken(t.id, id, audit);
    expect((await findByRestoreToken(t.id, token))?.id).toBe(id);
    expect(await findByRestoreToken(t.id, "wrong")).toBeNull();
    await convertMissedOrder(t.id, id, { quantities: [1], fulfillmentType: "pickup", customerName: "M" }, audit);
    expect(await findByRestoreToken(t.id, token)).toBeNull();
  });
});

describe("WhatsApp follow-up", () => {
  const restoreUrl = (slug: string, token: string) => `https://${slug}.example/checkout/restore?t=${token}`;

  it("with WhatsApp not connected, skips due follow-ups once and sends nothing", async () => {
    const { t, branch, pie } = await setup("mo-fu-off");
    const past = new Date(Date.now() - 60 * 60 * 1000);
    await capture(t.id, branch.id, pie.id, { whatsappConsent: true, now: past });
    await capture(t.id, branch.id, pie.id, { phone: "01112345678", now: past }); // no consent
    expect(await drainMissedOrderFollowUps(notConnectedSender, { restoreUrl })).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(await drainMissedOrderFollowUps(notConnectedSender, { restoreUrl })).toEqual({ sent: 0, skipped: 0, failed: 0 });
    const rows = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(rows.map((r) => r.followUpSkipReason ?? "none").sort()).toEqual(["none", "whatsapp_not_connected"]);
  });

  it("with a ready sender, sends exactly one message with a working cart link, after the delay", async () => {
    const { t, branch, pie } = await setup("mo-fu-on");
    const sent: string[] = [];
    const sender: FollowUpSender = {
      availability: async () => "ready",
      send: async (permit, m) => { sent.push(`${permit.waId} ${m.restoreUrl}`); return "wamid.1"; },
    };
    await capture(t.id, branch.id, pie.id, { whatsappConsent: true });
    expect((await drainMissedOrderFollowUps(sender, { restoreUrl })).sent).toBe(0); // not due for 30 minutes
    const later = new Date(Date.now() + 31 * 60 * 1000);
    expect(await drainMissedOrderFollowUps(sender, { restoreUrl, now: later })).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(await drainMissedOrderFollowUps(sender, { restoreUrl, now: later })).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^201012345678 https:\/\/mo-fu-on\.example\/checkout\/restore\?t=/);
    const token = sent[0].split("t=")[1];
    expect((await findByRestoreToken(t.id, token))?.status).toBe("followed_up");
    expect(await actions(t.id)).toContain("missed_order.followed_up");
  });

  it("an earlier cart link keeps working after a new one is made", async () => {
    const { t, branch, pie, audit } = await setup("mo-two-links");
    const { id } = await capture(t.id, branch.id, pie.id);
    const first = await createRestoreLinkToken(t.id, id, audit);
    const second = await createRestoreLinkToken(t.id, id, audit);
    expect((await findByRestoreToken(t.id, first))?.id).toBe(id);
    expect((await findByRestoreToken(t.id, second))?.id).toBe(id);
  });

  it("never sends when the consent was not given in the session that entered the phone", async () => {
    const { t, branch, pie } = await setup("mo-fu-session");
    const { id } = await capture(t.id, branch.id, pie.id, { whatsappConsent: true, now: new Date(Date.now() - 3600_000) });
    await withTenant(t.id, (tx) => tx.update(missedOrders).set({ consentSessionId: "someone-else" }).where(eq(missedOrders.id, id)));
    const sender: FollowUpSender = { availability: async () => "ready", send: async () => { throw new Error("must not send"); } };
    expect(await drainMissedOrderFollowUps(sender, { restoreUrl })).toEqual({ sent: 0, skipped: 1, failed: 0 });
    const [row] = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(row.followUpSkipReason).toBe("consent_other_session");
  });

  it("sends at most one follow-up per number per 24 hours across every store", async () => {
    const a = await setup("mo-fu-a");
    const b = await setup("mo-fu-b");
    const past = new Date(Date.now() - 3600_000);
    await capture(a.t.id, a.branch.id, a.pie.id, { whatsappConsent: true, now: past });
    await capture(b.t.id, b.branch.id, b.pie.id, { whatsappConsent: true, now: past });
    const sent: string[] = [];
    const sender: FollowUpSender = { availability: async () => "ready", send: async (p) => { sent.push(p.tenantId); return "wamid"; } };
    expect(await drainMissedOrderFollowUps(sender, { restoreUrl })).toEqual({ sent: 1, skipped: 1, failed: 0 });
    expect(sent).toHaveLength(1);
    const reasons = [
      ...(await withTenant(a.t.id, (tx) => tx.select().from(missedOrders))),
      ...(await withTenant(b.t.id, (tx) => tx.select().from(missedOrders))),
    ].map((r) => r.followUpSkipReason ?? r.status).sort();
    expect(reasons).toEqual(["followed_up", "number_recently_contacted"]);
  });

  it("a sender is only ever handed a permit the rules granted", async () => {
    const { t, branch, pie } = await setup("mo-fu-permit");
    await capture(t.id, branch.id, pie.id, { whatsappConsent: true, now: new Date(Date.now() - 3600_000) });
    const seen: unknown[] = [];
    const sender: FollowUpSender = { availability: async () => "ready", send: async (p) => { seen.push(p); return "wamid"; } };
    await drainMissedOrderFollowUps(sender, { restoreUrl });
    expect(seen).toHaveLength(1);
    expect(isFollowUpPermit(seen[0])).toBe(true);
    expect(isFollowUpPermit({ tenantId: t.id, missedOrderId: "x", waId: "201012345678" })).toBe(false);
  });

  it("respects an opt-out", async () => {
    const { t, branch, pie } = await setup("mo-fu-optout");
    const sender: FollowUpSender = { availability: async () => "opted_out", send: async () => { throw new Error("must not send"); } };
    await capture(t.id, branch.id, pie.id, { whatsappConsent: true, now: new Date(Date.now() - 3600_000) });
    expect(await drainMissedOrderFollowUps(sender, { restoreUrl })).toEqual({ sent: 0, skipped: 1, failed: 0 });
  });
});

describe("follow-up delay", () => {
  it("is the merchant's setting (audited), and a bad value is refused", async () => {
    const { t, branch, pie, audit } = await setup("mo-fu-delay");
    await setMissedOrderFollowUpMinutes(t.id, 5, audit);
    await expect(setMissedOrderFollowUpMinutes(t.id, 5000, audit)).rejects.toThrow(/1440/);
    const now = new Date("2026-12-08T10:00:00Z");
    await capture(t.id, branch.id, pie.id, { whatsappConsent: true, now });
    const [row] = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(row.followUpDueAt?.toISOString()).toBe("2026-12-08T10:05:00.000Z");
    expect(await actions(t.id)).toContain("settings.missed_order_follow_up_changed");
  });
});
