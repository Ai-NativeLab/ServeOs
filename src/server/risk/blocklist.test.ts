import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { blockedPhones } from "./schema";
import { blockPhone, unblockPhone, listBlockedPhones, isPhoneBlocked } from "./blocklist";
import { OrderNotAcceptedError, OrderProtectionConfigError } from "./errors";
import { seedProtectionStore, auditActions } from "./test-helpers";

describe("blocked_phones", () => {
  it("is invisible outside its tenant, fails closed without one, and refuses a row for another tenant (FORCE RLS)", async () => {
    const a = await seedProtectionStore("bl-rls-a");
    const b = await seedProtectionStore("bl-rls-b");
    await blockPhone(a.t.id, { phone: "01012345678" }, a.audit);
    expect(await withTenant(a.t.id, (tx) => tx.select().from(blockedPhones))).toHaveLength(1);
    expect(await withTenant(b.t.id, (tx) => tx.select().from(blockedPhones))).toHaveLength(0);
    expect(await db.select().from(blockedPhones)).toHaveLength(0);
    await expect(withTenant(b.t.id, (tx) => tx.insert(blockedPhones).values({ tenantId: a.t.id, phoneKey: "1", phone: "1" }))).rejects.toThrow();
  });
});

describe("blockPhone / unblockPhone", () => {
  it("blocks one number however it is typed, and blocking it again changes nothing", async () => {
    const { t, audit } = await seedProtectionStore("bl-norm");
    const first = await blockPhone(t.id, { phone: "01012345678", note: "  refused 3 deliveries " }, audit);
    const again = await blockPhone(t.id, { phone: "+20 101 234 5678" }, audit);
    expect(again.id).toBe(first.id);
    const list = await listBlockedPhones(t.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ phone: "01012345678", phoneKey: "1012345678", note: "refused 3 deliveries" });
    expect(await isPhoneBlocked(t.id, "٠١٠١٢٣٤٥٦٧٨")).toBe(true);
    expect(await isPhoneBlocked(t.id, "01112345678")).toBe(false);
  });

  it("refuses a number that is not a valid mobile for the store's country", async () => {
    const { t, audit } = await seedProtectionStore("bl-invalid");
    await expect(blockPhone(t.id, { phone: "123" }, audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
    await expect(blockPhone(t.id, { phone: "01012345678", note: "x".repeat(201) }, audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
  });

  it("audits block and unblock with the last four digits only", async () => {
    const { t, audit } = await seedProtectionStore("bl-audit");
    const row = await blockPhone(t.id, { phone: "01012345678" }, audit);
    await unblockPhone(t.id, row.id, audit);
    expect(await isPhoneBlocked(t.id, "01012345678")).toBe(false);
    const events = (await auditActions(t.id)).filter((e) => e.action.startsWith("risk."));
    expect(events.map((e) => e.action)).toEqual(["risk.phone_blocked", "risk.phone_unblocked"]);
    for (const e of events) {
      expect(JSON.stringify(e)).not.toContain("1012345678");
      expect(e.metadata).toMatchObject({ last4: "5678" });
    }
  });

  it("unblocking a number that is not blocked is refused", async () => {
    const { t, audit } = await seedProtectionStore("bl-unknown");
    await expect(unblockPhone(t.id, "00000000-0000-4000-8000-000000000000", audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
  });
});

describe("placeOrder with a blocked number", () => {
  it("refuses the shopper's storefront order with the neutral refusal, kept as blocked_phone", async () => {
    const { t, audit, order } = await seedProtectionStore("bl-web");
    await blockPhone(t.id, { phone: "01012345678" }, audit);
    const err = await placeOrder(t.id, order({ customerPhone: "+201012345678" })).catch((e) => e);
    expect(err).toBeInstanceOf(OrderNotAcceptedError);
    expect(err.code).toBe("order_not_accepted");
    expect(err.missedReason).toBe("blocked_phone");
    expect(err.messageFor("en")).toBe("We could not place this order. Please contact the store.");
    expect(err.messageFor("ar")).not.toMatch(/block|حظر|محظور/i);
  });

  it("refuses a WhatsApp order from a blocked number", async () => {
    const { t, audit, order } = await seedProtectionStore("bl-wa");
    await blockPhone(t.id, { phone: "01012345678" }, audit);
    await expect(placeOrder(t.id, order({ channel: "whatsapp", customerPhone: "+201012345678", audit: { fingerprint: audit.fingerprint, actorType: "customer" } })))
      .rejects.toBeInstanceOf(OrderNotAcceptedError);
  });

  it("never refuses a POS sale, nor the merchant's own staff-placed order", async () => {
    const { t, audit, order, staff } = await seedProtectionStore("bl-pos");
    await blockPhone(t.id, { phone: "01012345678" }, audit);
    await expect(placeOrder(t.id, order({ channel: "pos", cashierUserId: staff.id, audit }))).resolves.toMatchObject({ orderNumber: 1 });
    await expect(placeOrder(t.id, order({ audit }))).resolves.toMatchObject({ orderNumber: 2 });
  });

  it("places other numbers' orders as before", async () => {
    const { t, audit, order } = await seedProtectionStore("bl-other");
    await blockPhone(t.id, { phone: "01012345678" }, audit);
    await expect(placeOrder(t.id, order({ customerPhone: "01112345678" }))).resolves.toMatchObject({ orderNumber: 1 });
  });
});

describe("the blocklist reveals nothing to a junk order (review fix)", () => {
  it("a junk cart gets the same validation error whether or not the number is blocked", async () => {
    const { t, audit, order } = await seedProtectionStore("bl-junk");
    await blockPhone(t.id, { phone: "01012345678" }, audit);
    const junk = { lines: [{ productId: "00000000-0000-4000-8000-0000000000ff", quantity: 1, selectedOptionIds: [] }] };
    const blocked = await placeOrder(t.id, order({ ...junk })).catch((e) => e);
    const open = await placeOrder(t.id, order({ ...junk, customerPhone: "01112345678" })).catch((e) => e);
    expect(blocked.constructor).toBe(open.constructor);
    expect(blocked.code).toBe(open.code);
    expect(blocked.message).toBe(open.message);
    expect(blocked).not.toBeInstanceOf(OrderNotAcceptedError);
    // An unknown branch and an empty cart too.
    for (const over of [{ branchId: "00000000-0000-4000-8000-0000000000fe" }, { lines: [] }]) {
      const a = await placeOrder(t.id, order(over)).catch((e) => e);
      const b = await placeOrder(t.id, order({ ...over, customerPhone: "01112345678" })).catch((e) => e);
      expect(a).not.toBeInstanceOf(OrderNotAcceptedError);
      expect(a.code).toBe(b.code);
    }
  });
});

describe("blocking a WhatsApp-verified foreign number (review fix)", () => {
  it("is judged by the number's own country code, not the store's, and then refuses its orders", async () => {
    const { t, audit, order } = await seedProtectionStore("bl-foreign");
    const wa = (phone: string) => order({ channel: "whatsapp", customerPhone: phone, audit: { fingerprint: audit.fingerprint, actorType: "customer" } });
    for (const phone of ["+966501234567", "+971501234567", "+447700900123"]) {
      const placed = await placeOrder(t.id, wa(phone));
      expect(placed.orderNumber).toBeGreaterThan(0);
      // What the order page's "Block this number" posts: the order's own phone.
      await expect(blockPhone(t.id, { phone }, audit)).resolves.toMatchObject({ phone });
      await expect(placeOrder(t.id, wa(phone))).rejects.toBeInstanceOf(OrderNotAcceptedError);
    }
    // A Saudi number typed with 00 is the same number.
    expect(await isPhoneBlocked(t.id, "00966501234567")).toBe(true);
  });

  it("still refuses what is not a mobile number in its own country, or no number at all", async () => {
    const { t, audit } = await seedProtectionStore("bl-foreign-bad");
    for (const phone of ["+9665012", "+20123", "+1", "966501234567x"]) {
      await expect(blockPhone(t.id, { phone }, audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
    }
  });
});
