import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { auditEvents } from "@/server/audit/schema";
import { zatcaSubmissions } from "@/server/fiscal/zatca/schema";
import { getZatcaRegistration, listEgsUnits } from "@/server/fiscal/zatca/zatca-onboarding";
import { drainZatcaSubmissions } from "@/server/fiscal/zatca/zatca-worker";
import { ZatcaFiscalProvider } from "@/server/fiscal/zatca/provider";
import { fakeZatcaOnboarding } from "@/server/fiscal/zatca/test-support/fake-zatca";
import { ringSale, seedSaudiPos } from "@/server/fiscal/zatca/test-support/saudi-tenant";
import {
  addDevice, correctSubmission, makeDefaultDevice, onboardDevice, renewDevice, requeueSubmission, rerunChecks, retireDevice,
  saveRegistration,
} from "./operations";

const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
};

const REGISTRATION = {
  vatNumber: "399999999900003", sellerNameAr: "مطعم الاختبار", sellerNameEn: "Test Diner", sellerIdScheme: "CRN",
  sellerId: "1010010000", street: "الأمير سلطان", buildingNumber: "2322", district: "المربع", city: "الرياض",
  postalCode: "23333", environment: "sandbox", deliveryFeeVat: "standard_inclusive",
};
const DEVICE = { name: "Main server", location: "RRRD2929", industry: "Restaurants" };

async function fresh() {
  const pos = await seedSaudiPos({ activation: "none" });
  return { pos, audit: { actorUserId: pos.managerId, fingerprint: emptyFingerprint() } };
}

async function withDevice() {
  const { pos, audit } = await fresh();
  await saveRegistration(pos.tenantId, form(REGISTRATION), audit);
  await addDevice(pos.tenantId, form(DEVICE), audit);
  const [unit] = await listEgsUnits(pos.tenantId);
  return { pos, audit, unit };
}

describe("saveRegistration", () => {
  it("saves the form and reports success", async () => {
    const { pos, audit } = await fresh();
    expect(await saveRegistration(pos.tenantId, form(REGISTRATION), audit)).toEqual({ ok: true, message: "Tax registration saved", fields: {} });
    expect(await getZatcaRegistration(pos.tenantId)).toMatchObject({
      vatNumber: "399999999900003", environment: "sandbox", address: { street: "الأمير سلطان", postalCode: "23333" },
    });
  });

  it("puts each validation message under the form field it belongs to", async () => {
    const { pos, audit } = await fresh();
    const state = await saveRegistration(pos.tenantId, form({ ...REGISTRATION, vatNumber: "123", buildingNumber: "9", sellerNameAr: "Diner" }), audit);
    expect(state.ok).toBe(false);
    expect(Object.keys(state.fields).sort()).toEqual(["buildingNumber", "sellerNameAr", "vatNumber"]);
    expect(await getZatcaRegistration(pos.tenantId)).toBeNull();
  });
});

describe("device onboarding from the wizard", () => {
  it("adds a device, onboards it with the one-time password, and never echoes the password back", async () => {
    const { pos, audit, unit } = await withDevice();
    const zatca = fakeZatcaOnboarding();
    const state = await onboardDevice(pos.tenantId, form({ unitId: unit.id, otp: "123345" }), audit, { transport: zatca.transport });
    expect(state).toMatchObject({ ok: true });
    expect(JSON.stringify(state)).not.toContain("123345");
    expect((await listEgsUnits(pos.tenantId))[0]).toMatchObject({ status: "active" });
    const events = await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "zatca.unit.activated")));
    expect(events[0].actorUserId).toBe(pos.managerId);
  });

  it("shows ZATCA's refusal as a message, not an exception", async () => {
    const { pos, audit, unit } = await withDevice();
    const state = await onboardDevice(pos.tenantId, form({ unitId: unit.id, otp: "000000" }), audit, { transport: fakeZatcaOnboarding().transport });
    expect(state.ok).toBe(false);
    expect(state.message).toMatch(/one-time password/i);
    expect(JSON.stringify(state)).not.toContain("000000");
  });

  it("flags a malformed password on its field", async () => {
    const { pos, audit, unit } = await withDevice();
    const state = await onboardDevice(pos.tenantId, form({ unitId: unit.id, otp: "abc" }), audit, { transport: fakeZatcaOnboarding().transport });
    expect(state).toMatchObject({ ok: false, fields: { otp: expect.any(String) } });
  });

  it("re-runs failed compliance checks without a password, then renews and retires", async () => {
    const { pos, audit, unit } = await withDevice();
    const zatca = fakeZatcaOnboarding({ failComplianceDocument: 1 });
    const failed = await onboardDevice(pos.tenantId, form({ unitId: unit.id, otp: "123345" }), audit, { transport: zatca.transport });
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("BR-KSA-37");
    expect(await rerunChecks(pos.tenantId, unit.id, audit, { transport: zatca.transport })).toMatchObject({ ok: true });
    expect((await listEgsUnits(pos.tenantId))[0].status).toBe("active");

    expect(await renewDevice(pos.tenantId, form({ unitId: unit.id, otp: "123345" }), audit, { transport: zatca.transport })).toMatchObject({ ok: true });
    // The only active device of a live tenant cannot be retired: a message, not a crash.
    const refused = await retireDevice(pos.tenantId, unit.id, audit);
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/only active device/);

    // A second device can be made the default once it is active — and not before.
    await addDevice(pos.tenantId, form({ ...DEVICE, name: "Second" }), audit);
    const second = (await listEgsUnits(pos.tenantId))[1];
    expect(await makeDefaultDevice(pos.tenantId, second.id, audit)).toMatchObject({ ok: false });
    await onboardDevice(pos.tenantId, form({ unitId: second.id, otp: "123345" }), audit, { transport: zatca.transport });
    expect(await makeDefaultDevice(pos.tenantId, second.id, audit)).toMatchObject({ ok: true });
    expect((await listEgsUnits(pos.tenantId)).map((device) => device.isDefault)).toEqual([false, true]);
    // …after which the first can be retired, with the advice about its certificate.
    const retired = await retireDevice(pos.tenantId, unit.id, audit);
    expect(retired).toMatchObject({ ok: true });
    expect(retired.message).toMatch(/only after every invoice it issued shows as reported/);
  });
});

describe("submission actions", () => {
  const answering = (...answers: { status: number; body: unknown }[]) =>
    new ZatcaFiscalProvider({ reportInvoice: async () => answers.shift()!, clearInvoice: async () => answers.shift()! });

  it("re-queues a waiting document and issues a corrected one for a rejected document", async () => {
    const pos = await seedSaudiPos();
    const audit = { actorUserId: pos.managerId, fingerprint: emptyFingerprint() };
    await ringSale(pos);
    await ringSale(pos);
    await drainZatcaSubmissions({
      provider: answering({ status: 401, body: {} }, { status: 400, body: { reportingStatus: "NOT_REPORTED" } }), reconcile: false,
    });
    const rows = await withTenant(pos.tenantId, (tx) => tx.select().from(zatcaSubmissions).orderBy(zatcaSubmissions.icv));
    expect(rows.map((row) => row.status)).toEqual(["pending", "rejected"]);

    expect(await requeueSubmission(pos.tenantId, rows[0].id, audit)).toMatchObject({ ok: true });
    expect(await correctSubmission(pos.tenantId, rows[1].id, audit)).toMatchObject({ ok: true });
    // Neither action applies to the other kind of row, and each says so.
    expect(await requeueSubmission(pos.tenantId, rows[1].id, audit)).toMatchObject({ ok: false });
    expect(await correctSubmission(pos.tenantId, rows[0].id, audit)).toMatchObject({ ok: false });
    // A second correction while one is live changes nothing and says so.
    expect(await correctSubmission(pos.tenantId, rows[1].id, audit)).toMatchObject({ ok: false });
  });
});
