import { describe, it, expect, afterEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { zatcaEgsUnits, zatcaSubmissions, zatcaTenantConfig } from "./schema";
import {
  createEgsUnit, getZatcaRegistration, listEgsUnits, onboardEgsUnit, renewEgsUnit, requestComplianceCsid, retireEgsUnit,
  csrTemplateName, runComplianceChecks, saveZatcaRegistration, setDefaultEgsUnit, ZatcaInputError, type ZatcaRegistrationInput,
} from "./zatca-onboarding";
import { drainZatcaSubmissions } from "./zatca-worker";
import { ZatcaFiscalProvider } from "./provider";
import { readCertificate, verifyInvoiceSignature } from "./sign";
import { invoiceHash } from "./hash";
import { fakeZatcaOnboarding } from "./test-support/fake-zatca";
import { ringSale, seedSaudiPos } from "./test-support/saudi-tenant";

const REGISTRATION: ZatcaRegistrationInput = {
  vatNumber: "399999999900003", sellerNameAr: "مطعم الاختبار", sellerNameEn: "Test Diner", sellerId: "1010010000",
  address: { street: "الأمير سلطان", buildingNumber: "2322", district: "المربع", city: "الرياض", postalCode: "23333" },
};
const UNIT = { name: "Main till server", location: "RRRD2929", industry: "Restaurants" };

const actor = (pos: { managerId: string }) => ({ actorUserId: pos.managerId, fingerprint: emptyFingerprint() });

/** A Saudi tenant with a till but NO ZATCA rows — the state before the wizard. */
const freshTenant = () => seedSaudiPos({ activation: "none" });

async function registered() {
  const pos = await freshTenant();
  await saveZatcaRegistration(pos.tenantId, REGISTRATION);
  const unit = await createEgsUnit(pos.tenantId, UNIT);
  return { pos, unit };
}

const unitRow = async (tenantId: string, unitId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(zatcaEgsUnits).where(eq(zatcaEgsUnits.id, unitId))))[0];
const auditActions = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((event) => event.action).filter((action) => action.startsWith("zatca."));

afterEach(() => {
  delete process.env.ZATCA_ARCHIVE_TARGET;
});

describe("saveZatcaRegistration", () => {
  it("stores the seller's tax identity and leaves the tenant not yet live", async () => {
    const pos = await freshTenant();
    const view = await saveZatcaRegistration(pos.tenantId, REGISTRATION, actor(pos));
    expect(view).toMatchObject({
      vatNumber: "399999999900003", sellerNameAr: "مطعم الاختبار", sellerIdScheme: "CRN", environment: "sandbox",
      activationStatus: "pending", deliveryFeeVat: "standard_inclusive", address: { buildingNumber: "2322", postalCode: "23333" },
    });
    expect(await getZatcaRegistration(pos.tenantId)).toEqual(view);
    const [event] = await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "zatca.config.updated")));
    expect(event.actorUserId).toBe(pos.managerId);
  });

  it.each([
    ["a VAT number that does not begin and end with 3", { vatNumber: "123456789012345" }, "vatNumber"],
    ["a seller name with no Arabic", { sellerNameAr: "Test Diner" }, "sellerNameAr"],
    ["a building number that is not 4 digits", { address: { ...REGISTRATION.address, buildingNumber: "23" } }, "address.buildingNumber"],
    ["a postal code that is not 5 digits", { address: { ...REGISTRATION.address, postalCode: "2333" } }, "address.postalCode"],
    ["a missing district", { address: { ...REGISTRATION.address, district: " " } }, "address.district"],
  ])("refuses %s, naming the field", async (_label, override, path) => {
    const pos = await freshTenant();
    const error = await saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, ...override }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ZatcaInputError);
    expect((error as ZatcaInputError).issues.map((issue) => issue.path)).toContain(path);
  });

  it("refuses a tenant that is not in Saudi Arabia", async () => {
    const pos = await freshTenant();
    await db.update(tenants).set({ country: "EG" }).where(eq(tenants.id, pos.tenantId));
    await expect(saveZatcaRegistration(pos.tenantId, REGISTRATION)).rejects.toBeInstanceOf(ZatcaInputError);
  });

  it("refuses a Saudi tenant that does not price in SAR", async () => {
    const pos = await freshTenant();
    await db.update(tenants).set({ currency: "EGP" }).where(eq(tenants.id, pos.tenantId));
    await expect(saveZatcaRegistration(pos.tenantId, REGISTRATION)).rejects.toThrow(/SAR/);
  });

  it("refuses production until the deployment has an invoice archive, without naming server settings", async () => {
    const pos = await freshTenant();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = await saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, environment: "production" }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ZatcaInputError);
    expect((error as Error).message).not.toMatch(/ZATCA_[A-Z]|process\.env|env key/);
    // The setting's name is for whoever fixes the deployment: it is in the log.
    expect(log.mock.calls.flat().join(" ")).toMatch(/ZATCA_ARCHIVE_TARGET/);
    log.mockRestore();
    process.env.ZATCA_ARCHIVE_TARGET = "s3://ksa-archive";
    expect((await saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, environment: "production" })).environment).toBe("production");
  });

  it("refuses to change environment while any non-retired device holds a certificate from the current one", async () => {
    const { pos, unit } = await registered();
    // Only a compliance certificate so far — not active, but it is a sandbox certificate.
    await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: fakeZatcaOnboarding({ failComplianceDocument: 1 }).transport });
    await expect(saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, environment: "simulation" })).rejects.toThrow(/environment/);
    // Retiring the device releases it.
    await retireEgsUnit(pos.tenantId, unit.id);
    expect((await saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, environment: "simulation" })).environment).toBe("simulation");
  });

  it("does not onboard a production device while the production gate is closed, and calls ZATCA for nothing", async () => {
    const pos = await freshTenant();
    process.env.ZATCA_ARCHIVE_TARGET = "s3://ksa-archive";
    process.env.ZATCA_API_BASE_PRODUCTION = "https://zatca.test/core";
    try {
      await saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, environment: "production" });
      const unit = await createEgsUnit(pos.tenantId, UNIT);
      delete process.env.ZATCA_ARCHIVE_TARGET;
      const zatca = fakeZatcaOnboarding();
      const log = vi.spyOn(console, "warn").mockImplementation(() => {});
      const result = await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport });
      expect(result).toMatchObject({ ok: false, code: "not-ready", unit: { status: "draft" } });
      expect(result.ok === false && result.message).not.toMatch(/ZATCA_[A-Z]/);
      expect(zatca.calls).toHaveLength(0);
      expect(log.mock.calls.flat().join(" ")).toMatch(/ZATCA_ARCHIVE_TARGET/);
      log.mockRestore();
    } finally {
      delete process.env.ZATCA_API_BASE_PRODUCTION;
    }
  });

  it.each([
    ["simulation", "ZATCA_API_BASE_SIMULATION"],
    ["production", "ZATCA_API_BASE_PRODUCTION"],
  ] as const)("refuses to onboard in %s when the deployment has no address for it — in owner words, calling ZATCA for nothing", async (environment, setting) => {
    const pos = await freshTenant();
    process.env.ZATCA_ARCHIVE_TARGET = "s3://ksa-archive"; // the production gate is open; this is a different gap
    delete process.env[setting];
    await saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, environment });
    const unit = await createEgsUnit(pos.tenantId, UNIT);
    const zatca = fakeZatcaOnboarding();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport });
      expect(result).toMatchObject({ ok: false, code: "not-ready", unit: { status: "draft" } });
      expect(result.ok === false && result.message).toMatch(/contact ServeOS support/i);
      expect(result.ok === false && result.message).not.toMatch(/ZATCA_[A-Z]|env key|process\.env/);
      expect(zatca.calls).toHaveLength(0);
      // No key was generated for a request that could not be sent.
      expect((await unitRow(pos.tenantId, unit.id)).privateKeyRef).toBeNull();
      // The setting's name is for whoever fixes the deployment: it is in the log.
      expect(log.mock.calls.flat().join(" ")).toContain(setting);
    } finally {
      log.mockRestore();
    }
  });

  it("refuses a renewal the same way when the address has gone missing after go-live", async () => {
    const pos = await freshTenant();
    process.env.ZATCA_API_BASE_SIMULATION = "https://zatca.test/simulation";
    const zatca = fakeZatcaOnboarding();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, environment: "simulation" });
      const unit = await createEgsUnit(pos.tenantId, UNIT);
      expect(await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport })).toMatchObject({ ok: true });
      const callsBefore = zatca.calls.length;
      delete process.env.ZATCA_API_BASE_SIMULATION;
      const result = await renewEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport });
      expect(result).toMatchObject({ ok: false, code: "not-ready", unit: { status: "active" } });
      expect(result.ok === false && result.message).not.toMatch(/ZATCA_[A-Z]/);
      expect(zatca.calls).toHaveLength(callsBefore);
      expect(log.mock.calls.flat().join(" ")).toContain("ZATCA_API_BASE_SIMULATION");
    } finally {
      log.mockRestore();
      delete process.env.ZATCA_API_BASE_SIMULATION;
    }
  });

  it("refuses to move an active device's tenant to another environment", async () => {
    const { pos, unit } = await registered();
    await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: fakeZatcaOnboarding().transport });
    await expect(saveZatcaRegistration(pos.tenantId, { ...REGISTRATION, environment: "simulation" })).rejects.toThrow(/environment/);
  });
});

describe("createEgsUnit", () => {
  it("adds a draft device with a ZATCA-format serial and makes the first one the default", async () => {
    const { pos, unit } = await registered();
    expect(unit).toMatchObject({ status: "draft", invoiceTypes: "0100", lastIcv: 0, name: "Main till server" });
    expect(unit.egsSerial).toBe(`1-ServeOS|2-ServeOS-Cloud-1|3-${unit.id}`);
    expect((await getZatcaRegistration(pos.tenantId))?.defaultEgsUnitId).toBe(unit.id);
  });

  it("needs the tax registration first", async () => {
    const pos = await freshTenant();
    await expect(createEgsUnit(pos.tenantId, UNIT)).rejects.toBeInstanceOf(ZatcaInputError);
  });
});

describe("onboardEgsUnit", () => {
  it("takes a device from draft to active: CSR with the password, three compliance documents, production certificate", async () => {
    const { pos, unit } = await registered();
    const zatca = fakeZatcaOnboarding();
    const result = await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport }, actor(pos));
    expect(result).toMatchObject({ ok: true, unit: { status: "active", lastIcv: 3 } });
    expect(result.unit.certificateNotAfter).toBeInstanceOf(Date);
    expect(zatca.calls.map((call) => call.api)).toEqual([
      "compliance", "compliance-invoice", "compliance-invoice", "compliance-invoice", "production",
    ]);

    // The CSR names this taxpayer and this device.
    const [csid] = zatca.calls;
    expect(csid.api === "compliance" && csid.otp).toBe("123345");
    expect(csid.api === "compliance" && csid.csrPem).toContain("BEGIN CERTIFICATE REQUEST");

    // The three documents: invoice, credit note, debit note — counters 1..3, chained.
    const documents = zatca.calls.flatMap((call) => (call.api === "compliance-invoice" ? [call.xml] : []));
    expect(documents.map((xml) => /<cbc:InvoiceTypeCode name="0200000">(\d+)</.exec(xml)?.[1])).toEqual(["388", "381", "383"]);
    expect(documents.map((xml) => /<cbc:ID>ICV<\/cbc:ID><cbc:UUID>(\d+)</.exec(xml)?.[1])).toEqual(["1", "2", "3"]);
    expect(documents[1]).toContain(`<cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${invoiceHash(documents[0])}</cbc:EmbeddedDocumentBinaryObject>`);
    expect(documents[1]).toContain("<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>COMPLIANCE-1</cbc:ID>");

    // The tenant is live, on this device.
    expect(await getZatcaRegistration(pos.tenantId)).toMatchObject({ activationStatus: "active", defaultEgsUnitId: unit.id });
    expect((await getZatcaRegistration(pos.tenantId))?.activatedAt).toBeInstanceOf(Date);
    expect(await auditActions(pos.tenantId)).toEqual(expect.arrayContaining([
      "zatca.unit.compliance_csid_issued", "zatca.unit.compliance_checked", "zatca.unit.activated",
    ]));
  });

  it("keeps the key and both secrets sealed, and the password nowhere", async () => {
    const { pos, unit } = await registered();
    await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: fakeZatcaOnboarding().transport });
    const row = await unitRow(pos.tenantId, unit.id);
    for (const reference of [row.privateKeyRef, row.complianceSecretRef, row.productionSecretRef]) {
      expect(reference).toMatch(/^enc:v1:/);
    }
    const everything = JSON.stringify([row, await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents))]);
    expect(everything).not.toContain("123345");
    expect(everything).not.toContain("PRIVATE KEY");
    // The view the dashboard gets has no reference to any of them.
    const [view] = await listEgsUnits(pos.tenantId);
    expect(JSON.stringify(view)).not.toMatch(/enc:v1|Ref|secret/i);
  });

  it("then issues real invoices on the same sequence, signed with the production certificate", async () => {
    const { pos, unit } = await registered();
    const zatca = fakeZatcaOnboarding();
    await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport });
    await ringSale(pos);
    const [row] = await withTenant(pos.tenantId, (tx) => tx.select().from(zatcaSubmissions));
    expect(row).toMatchObject({ icv: 4, egsUnitId: unit.id, status: "pending" });
    const production = zatca.certificateFor((await unitRow(pos.tenantId, unit.id)).productionCertificate!)!;
    expect(row.signedXml).toContain(`<ds:X509Certificate>${production}</ds:X509Certificate>`);
    const signature = /<ds:SignatureValue>([^<]+)</.exec(row.signedXml!)![1];
    expect(verifyInvoiceSignature(Buffer.from(row.invoiceHash!, "base64"), signature, readCertificate(production).publicKey)).toBe(true);
  });

  it("reports ZATCA's refusal of the one-time password and lets the owner try again", async () => {
    const { pos, unit } = await registered();
    const zatca = fakeZatcaOnboarding();
    const refused = await onboardEgsUnit(pos.tenantId, unit.id, { otp: "000000" }, { transport: zatca.transport });
    expect(refused).toMatchObject({ ok: false, code: "invalid-otp", unit: { status: "csr_generated" } });
    expect(refused.ok === false && refused.message).not.toContain("000000");
    expect(await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport }))
      .toMatchObject({ ok: true, unit: { status: "active" } });
  });

  it("asks for the password when it is needed and was not given", async () => {
    const { pos, unit } = await registered();
    expect(await onboardEgsUnit(pos.tenantId, unit.id, {}, { transport: fakeZatcaOnboarding().transport }))
      .toMatchObject({ ok: false, code: "invalid-otp" });
    await expect(requestComplianceCsid(pos.tenantId, unit.id, { otp: "12ab" }, { transport: fakeZatcaOnboarding().transport }))
      .rejects.toBeInstanceOf(ZatcaInputError);
  });

  it("stops at a failed compliance check with ZATCA's reason, and resumes without another password", async () => {
    const { pos, unit } = await registered();
    const failing = fakeZatcaOnboarding({ failComplianceDocument: 2 });
    const result = await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: failing.transport });
    expect(result).toMatchObject({ ok: false, code: "compliance-checks-failed", unit: { status: "compliance_failed" } });
    expect(result.ok === false && result.message).toContain("BR-KSA-37");
    expect(result.unit.complianceReport?.map((check) => [check.document, check.passed])).toEqual([
      ["simplified_invoice", true], ["simplified_credit_note", false], ["simplified_debit_note", true],
    ]);
    expect(failing.calls.some((call) => call.api === "production")).toBe(false);
    expect((await getZatcaRegistration(pos.tenantId))?.activationStatus).toBe("pending");

    // Same compliance certificate, no password: the checks are simply run again
    // (three more documents, three more counters — none is ever reused).
    const again = await runComplianceChecks(pos.tenantId, unit.id, { transport: failing.transport });
    expect(again).toMatchObject({ ok: true, unit: { status: "compliance_passed", lastIcv: 6 } });
    expect(failing.calls.filter((call) => call.api === "compliance")).toHaveLength(1);
    expect(await onboardEgsUnit(pos.tenantId, unit.id, {}, { transport: failing.transport })).toMatchObject({ ok: true, unit: { status: "active" } });
  });

  it("says ZATCA is unreachable without losing the device's progress", async () => {
    const { pos, unit } = await registered();
    const down = { ...fakeZatcaOnboarding().transport, requestComplianceCsid: () => Promise.reject(new Error("ECONNRESET")) };
    expect(await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: down }))
      .toMatchObject({ ok: false, code: "zatca-unreachable", unit: { status: "csr_generated" } });
  });

  it("wakes documents that were waiting for a working device", async () => {
    const pos = await seedSaudiPos();
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "suspended" }));
    await ringSale(pos); // waits: no device can sign
    const replacement = await createEgsUnit(pos.tenantId, UNIT);
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaTenantConfig).set({ defaultEgsUnitId: replacement.id }));
    await onboardEgsUnit(pos.tenantId, replacement.id, { otp: "123345" }, { transport: fakeZatcaOnboarding().transport });
    const reported = { status: 200, body: { reportingStatus: "REPORTED" } };
    const provider = new ZatcaFiscalProvider({ reportInvoice: async () => reported, clearInvoice: async () => reported });
    expect(await drainZatcaSubmissions({ provider, reconcile: false })).toMatchObject({ accepted: 1 });
    const [row] = await withTenant(pos.tenantId, (tx) => tx.select().from(zatcaSubmissions));
    expect(row).toMatchObject({ status: "reported", egsUnitId: replacement.id, icv: 4 });
  });
});

describe("renewEgsUnit", () => {
  async function active() {
    const { pos, unit } = await registered();
    const zatca = fakeZatcaOnboarding();
    await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport });
    return { pos, unit, zatca };
  }

  it("replaces the key and certificate and keeps the sequence where it was", async () => {
    const { pos, unit, zatca } = await active();
    await ringSale(pos); // counter 4
    const before = await unitRow(pos.tenantId, unit.id);
    const result = await renewEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport }, actor(pos));
    expect(result).toMatchObject({ ok: true, unit: { status: "active", lastIcv: 4 } });
    const after = await unitRow(pos.tenantId, unit.id);
    expect(after.productionCertificate).not.toBe(before.productionCertificate);
    expect(after.privateKeyRef).not.toBe(before.privateKeyRef);
    expect(after.lastInvoiceHash).toBe(before.lastInvoiceHash);
    const renewal = zatca.calls.at(-1)!;
    expect(renewal.api === "renewal" && renewal.credentials.binarySecurityToken).toBe(before.productionCertificate);
    expect(await auditActions(pos.tenantId)).toContain("zatca.unit.renewed");

    // The next invoice continues the chain under the new certificate.
    await ringSale(pos);
    const rows = await withTenant(pos.tenantId, (tx) => tx.select().from(zatcaSubmissions).orderBy(zatcaSubmissions.icv));
    expect(rows.map((row) => row.icv)).toEqual([4, 5]);
    expect(rows[1].previousInvoiceHash).toBe(rows[0].invoiceHash);
    expect(rows[1].signedXml).toContain(zatca.certificateFor(after.productionCertificate!)!);
  });

  it("leaves the working certificate untouched when the password is refused", async () => {
    const { pos, unit, zatca } = await active();
    const before = await unitRow(pos.tenantId, unit.id);
    expect(await renewEgsUnit(pos.tenantId, unit.id, { otp: "999999" }, { transport: zatca.transport }))
      .toMatchObject({ ok: false, code: "invalid-otp", unit: { status: "active" } });
    const after = await unitRow(pos.tenantId, unit.id);
    expect([after.productionCertificate, after.privateKeyRef]).toEqual([before.productionCertificate, before.privateKeyRef]);
  });

  it("goes back through the compliance checks when ZATCA asks for them (HTTP 428)", async () => {
    const { pos, unit } = await active();
    const before = await unitRow(pos.tenantId, unit.id);
    const strict = fakeZatcaOnboarding({ renewalNeedsCompliance: true });
    // The renewing ZATCA must recognise the current production certificate.
    const transport = { ...strict.transport, renewProductionCsid: (base: string, _creds: unknown, input: { otp: string; csrBase64: string }) =>
      strict.transport.requestComplianceCsid(base, input).then((response) =>
        (response.status === 200 ? { status: 428, body: { value: { ...(response.body as object), dispositionMessage: "NOT_COMPLIANT" } } } : response)) };
    const result = await renewEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport });
    expect(result).toMatchObject({ ok: true, unit: { status: "active", lastIcv: 6 } });
    expect(strict.calls.map((call) => call.api)).toEqual(["compliance", "compliance-invoice", "compliance-invoice", "compliance-invoice", "production"]);
    expect((await unitRow(pos.tenantId, unit.id)).productionCertificate).not.toBe(before.productionCertificate);
  });

  it("refuses a device that was never onboarded", async () => {
    const { pos, unit } = await registered();
    expect(await renewEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: fakeZatcaOnboarding().transport }))
      .toMatchObject({ ok: false, code: "not-ready" });
  });
});

describe("the default device", () => {
  it("moves to the first device that actually activates when the original default never did", async () => {
    const { pos, unit: first } = await registered();
    // The first device fails its compliance checks and is abandoned.
    await onboardEgsUnit(pos.tenantId, first.id, { otp: "123345" }, { transport: fakeZatcaOnboarding({ failComplianceDocument: 1 }).transport });
    expect((await getZatcaRegistration(pos.tenantId))?.defaultEgsUnitId).toBe(first.id);

    const second = await createEgsUnit(pos.tenantId, { ...UNIT, name: "Replacement" });
    await onboardEgsUnit(pos.tenantId, second.id, { otp: "123345" }, { transport: fakeZatcaOnboarding().transport });
    expect(await getZatcaRegistration(pos.tenantId)).toMatchObject({ activationStatus: "active", defaultEgsUnitId: second.id });

    // …and sales are invoiced from it instead of waiting on the dead one.
    await ringSale(pos);
    const [row] = await withTenant(pos.tenantId, (tx) => tx.select().from(zatcaSubmissions));
    expect(row).toMatchObject({ egsUnitId: second.id, problemCode: null });
    expect(row.uuid).toBeTruthy();
  });

  it("lets a device that failed its checks be retired and replaced", async () => {
    const { pos, unit: first } = await registered();
    await onboardEgsUnit(pos.tenantId, first.id, { otp: "123345" }, { transport: fakeZatcaOnboarding({ failComplianceDocument: 1 }).transport });
    expect(await retireEgsUnit(pos.tenantId, first.id)).toMatchObject({ status: "retired" });
    // Nothing is the default until a device is active.
    expect((await getZatcaRegistration(pos.tenantId))?.defaultEgsUnitId).toBeNull();
    const second = await createEgsUnit(pos.tenantId, { ...UNIT, name: "Replacement" });
    await onboardEgsUnit(pos.tenantId, second.id, { otp: "123345" }, { transport: fakeZatcaOnboarding().transport });
    expect((await getZatcaRegistration(pos.tenantId))?.defaultEgsUnitId).toBe(second.id);
  });

  it("is handed to another active device when the default is retired", async () => {
    const { pos, unit: first } = await registered();
    const zatca = fakeZatcaOnboarding();
    await onboardEgsUnit(pos.tenantId, first.id, { otp: "123345" }, { transport: zatca.transport });
    const second = await createEgsUnit(pos.tenantId, { ...UNIT, name: "Second" });
    await onboardEgsUnit(pos.tenantId, second.id, { otp: "123345" }, { transport: zatca.transport });
    expect((await getZatcaRegistration(pos.tenantId))?.defaultEgsUnitId).toBe(first.id);

    await retireEgsUnit(pos.tenantId, first.id);
    expect((await getZatcaRegistration(pos.tenantId))?.defaultEgsUnitId).toBe(second.id);
    await ringSale(pos);
    const [row] = await withTenant(pos.tenantId, (tx) => tx.select().from(zatcaSubmissions));
    expect(row.egsUnitId).toBe(second.id);
  });

  it("can be chosen by the owner among active devices, and only among those", async () => {
    const { pos, unit: first } = await registered();
    const zatca = fakeZatcaOnboarding();
    await onboardEgsUnit(pos.tenantId, first.id, { otp: "123345" }, { transport: zatca.transport });
    const second = await createEgsUnit(pos.tenantId, { ...UNIT, name: "Second" });
    await expect(setDefaultEgsUnit(pos.tenantId, second.id)).rejects.toThrow(/active/);
    await onboardEgsUnit(pos.tenantId, second.id, { otp: "123345" }, { transport: zatca.transport });

    await setDefaultEgsUnit(pos.tenantId, second.id, actor(pos));
    expect((await getZatcaRegistration(pos.tenantId))?.defaultEgsUnitId).toBe(second.id);
    expect((await listEgsUnits(pos.tenantId)).map((unit) => [unit.id, unit.isDefault])).toEqual([[first.id, false], [second.id, true]]);
    expect(await auditActions(pos.tenantId)).toContain("zatca.unit.default_changed");
  });
});

describe("retireEgsUnit", () => {
  it("refuses to retire the only active device of a live tenant, and retires it once there is another", async () => {
    const { pos, unit } = await registered();
    const zatca = fakeZatcaOnboarding();
    await onboardEgsUnit(pos.tenantId, unit.id, { otp: "123345" }, { transport: zatca.transport });
    await expect(retireEgsUnit(pos.tenantId, unit.id)).rejects.toThrow(/only active device/);
    const second = await createEgsUnit(pos.tenantId, { ...UNIT, name: "Second" });
    await onboardEgsUnit(pos.tenantId, second.id, { otp: "123345" }, { transport: zatca.transport });
    expect(await retireEgsUnit(pos.tenantId, unit.id, actor(pos))).toMatchObject({ status: "retired" });
    const [event] = await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "zatca.unit.retired"), eq(auditEvents.entityId, unit.id))));
    expect(event.actorUserId).toBe(pos.managerId);
  });
});

describe("csrTemplateName", () => {
  it("follows the selected environment, and can be overridden per environment", () => {
    expect(csrTemplateName("production")).toBe("ZATCA-Code-Signing");
    expect(csrTemplateName("simulation")).toBe("PREZATCA-Code-Signing");
    expect(csrTemplateName("sandbox")).toBe("TSTZATCA-Code-Signing");
    process.env.ZATCA_CSR_TEMPLATE_SANDBOX = "ZATCA-Code-Signing";
    try {
      expect(csrTemplateName("sandbox")).toBe("ZATCA-Code-Signing");
    } finally {
      delete process.env.ZATCA_CSR_TEMPLATE_SANDBOX;
    }
  });
});
