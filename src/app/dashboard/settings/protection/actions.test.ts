import { describe, it, expect, vi } from "vitest";
import { getOrderProtection, isPhoneBlocked, listBlockedPhones } from "@/server/risk";
import { seedProtectionStore, auditActions } from "@/server/risk/test-helpers";
import { visibleSettingsTabs } from "../tabs";
import { saveOrderProtectionAction, blockPhoneAction, unblockPhoneAction } from "./actions";

let currentMockUser: { tenantId: string; user: { id: string }; roleKeys: string[] } | null = null;
vi.mock("../../customers-permission", () => ({
  requireCustomersPermission: async () => {
    if (!currentMockUser) throw new Error("No mock user set");
    return currentMockUser;
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));

const form = (entries: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) fd.set(k, v);
  return fd;
};

describe("Settings → Order protection", () => {
  it("is a tab for owners and managers (customers:manage), not for staff", () => {
    const has = (role: "owner" | "manager" | "staff") => visibleSettingsTabs([role]).some((t) => t.href === "/dashboard/settings/protection");
    expect(has("owner")).toBe(true);
    expect(has("manager")).toBe(true);
    expect(has("staff")).toBe(false);
  });

  it("saves every rule through the audited service, and turns the limit off when unticked", async () => {
    const { t, staff } = await seedProtectionStore("set-save");
    currentMockUser = { tenantId: t.id, user: { id: staff.id }, roleKeys: ["owner"] };
    expect(await saveOrderProtectionAction(form({
      limitOn: "on", maxOrdersPerPhonePerDay: "3", phoneConfirmation: "on", botCheck: "on", minSecondsOnPage: "6",
    }))).toBeUndefined();
    expect(await getOrderProtection(t.id)).toEqual({ maxOrdersPerPhonePerDay: 3, phoneConfirmation: true, botCheck: true, minSecondsOnPage: 6 });
    await saveOrderProtectionAction(form({ maxOrdersPerPhonePerDay: "3", minSecondsOnPage: "6" }));
    expect(await getOrderProtection(t.id)).toEqual({ maxOrdersPerPhonePerDay: null, phoneConfirmation: false, botCheck: false, minSecondsOnPage: 6 });
    const events = (await auditActions(t.id)).filter((e) => e.action === "settings.order_protection_changed");
    expect(events).toHaveLength(2);
    expect(events[0].actorUserId).toBe(staff.id);
  });

  it("returns a readable error for an out-of-range value instead of throwing", async () => {
    const { t, staff } = await seedProtectionStore("set-range");
    currentMockUser = { tenantId: t.id, user: { id: staff.id }, roleKeys: ["owner"] };
    expect(await saveOrderProtectionAction(form({ limitOn: "on", maxOrdersPerPhonePerDay: "50", minSecondsOnPage: "4" })))
      .toEqual({ error: "The daily limit must be a whole number from 1 to 20, or off" });
  });

  it("blocks and unblocks a number, with a readable error for a bad number", async () => {
    const { t, staff } = await seedProtectionStore("set-block");
    currentMockUser = { tenantId: t.id, user: { id: staff.id }, roleKeys: ["manager"] };
    expect(await blockPhoneAction(form({ phone: "abc" }))).toEqual({ error: "Enter a valid mobile number" });
    expect(await blockPhoneAction(form({ phone: "01012345678", note: "fake orders", orderId: "o-1" }))).toBeUndefined();
    expect(await isPhoneBlocked(t.id, "01012345678")).toBe(true);
    const [row] = await listBlockedPhones(t.id);
    expect(await unblockPhoneAction(row.id)).toBeUndefined();
    expect(await isPhoneBlocked(t.id, "01012345678")).toBe(false);
    expect(await unblockPhoneAction(row.id)).toEqual({ error: "That number is not blocked" });
  });
});
