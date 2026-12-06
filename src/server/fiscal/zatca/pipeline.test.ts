import { describe, it, expect } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { etaSubmissions } from "@/server/fiscal/schema";
import { activateFiscal, seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { recordSale } from "@/server/pos/record-sale";
import { issueRefund, type RefundActor } from "@/server/pos/refund";
import { setVatEnabled } from "@/server/tenancy/settings";
import { zatcaEgsUnits, zatcaSubmissions, zatcaTenantConfig } from "./schema";
import { enqueueCorrectedZatcaDocument, enqueueZatcaDocument, isZatcaEnabled } from "./zatca-enqueue";
import { finalizeZatcaSubmission } from "./zatca-finalize";
import { drainZatcaSubmissions } from "./zatca-worker";
import { ZatcaFiscalProvider } from "./provider";
import type { ZatcaApiResponse, ZatcaSubmitRequest, ZatcaTransport } from "./transport";
import { invoiceHash } from "./hash";
import { decodeQr } from "./qr";
import { GENESIS_PREVIOUS_INVOICE_HASH } from "./chain";
import { readCertificate, verifyInvoiceSignature } from "./sign";
import { testSigner } from "./test-support/test-signer";
import { ringSale, seedSaudiPos, type SaudiPos } from "./test-support/saudi-tenant";

const rowsOf = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.select().from(zatcaSubmissions).orderBy(asc(zatcaSubmissions.createdAt), asc(zatcaSubmissions.icv)));
const unitOf = async (pos: SaudiPos) =>
  (await withTenant(pos.tenantId, (tx) => tx.select().from(zatcaEgsUnits).where(eq(zatcaEgsUnits.id, pos.unitId))))[0];
const setActivation = (tenantId: string, activationStatus: "active" | "pending") =>
  withTenant(tenantId, (tx) => tx.update(zatcaTenantConfig).set({ activationStatus }));

function actorFrom(pos: SaudiPos): RefundActor {
  return {
    tenantId: pos.ctx.tenantId, branchId: pos.ctx.branchId, actorUserId: pos.ctx.cashierUserId,
    permissions: pos.ctx.permissions, fingerprint: pos.ctx.fingerprint,
  } as RefundActor;
}

const fullRefund = (pos: SaudiPos, orderId: string, amount: number) => issueRefund(actorFrom(pos), {
  orderId, kind: "full", lines: [], payments: [{ method: "cash", amount }],
  reasonCode: "customer_changed_mind", clientRefundId: `sa-r-${orderId}`,
});

/** A ZATCA that answers from a script; records every request it was sent. */
function scriptedZatca(...responses: (ZatcaApiResponse | Error)[]) {
  const requests: ZatcaSubmitRequest[] = [];
  const answer = (request: ZatcaSubmitRequest): Promise<ZatcaApiResponse> => {
    requests.push(request);
    const next = responses.shift();
    if (!next) return Promise.reject(new Error("scripted ZATCA: no answer left"));
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  const transport: ZatcaTransport = {
    reportInvoice: (_base, _creds, request) => answer(request),
    clearInvoice: (_base, _creds, request) => answer(request),
  };
  return { provider: new ZatcaFiscalProvider(transport), requests };
}

const REPORTED: ZatcaApiResponse = {
  status: 200,
  body: { validationResults: { warningMessages: [], errorMessages: [], status: "PASS" }, reportingStatus: "REPORTED" },
};
const drain = (provider: ZatcaFiscalProvider, now?: () => Date) =>
  drainZatcaSubmissions({ provider, reconcile: false, ...(now ? { now } : {}) });

describe("isZatcaEnabled — country SA and activation active", () => {
  it("is false until the tenant's ZATCA registration is active", async () => {
    const none = await seedSaudiPos({ activation: "none" });
    const pending = await seedSaudiPos({ activation: "pending" });
    const active = await seedSaudiPos();
    expect(await isZatcaEnabled(none.tenantId)).toBe(false);
    expect(await isZatcaEnabled(pending.tenantId)).toBe(false);
    expect(await isZatcaEnabled(active.tenantId)).toBe(true);
  });

  it("is false for a tenant outside Saudi Arabia even with a registration row", async () => {
    const pos = await seedSaudiPos();
    await db.update(tenants).set({ country: "EG" }).where(eq(tenants.id, pos.tenantId));
    expect(await isZatcaEnabled(pos.tenantId)).toBe(false);
  });
});

describe("a Saudi sale", () => {
  it("issues a signed simplified invoice, first in its sequence, queued for reporting", async () => {
    const pos = await seedSaudiPos();
    const sale = await ringSale(pos);
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({
      kind: "simplified_invoice", orderId: sale.orderId, status: "pending", egsUnitId: pos.unitId,
      icv: 1, previousInvoiceHash: GENESIS_PREVIOUS_INVOICE_HASH, invoiceNumber: String(sale.orderNumber),
    });
    expect(row.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(await unitOf(pos)).toMatchObject({ lastIcv: 1, lastInvoiceHash: row.invoiceHash });
  });

  it("stores a document whose hash, signature and QR all check out independently", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [row] = await rowsOf(pos.tenantId);
    const xml = row.signedXml!;
    expect(invoiceHash(xml)).toBe(row.invoiceHash);
    const signature = /<ds:SignatureValue>([^<]+)</.exec(xml)![1];
    const certificate = readCertificate(testSigner().certificate);
    expect(verifyInvoiceSignature(Buffer.from(row.invoiceHash!, "base64"), signature, certificate.publicKey)).toBe(true);
    expect(decodeQr(row.qrPayload!)).toMatchObject({
      sellerName: "مطعم الاختبار", vatNumber: "399999999900003", totalWithVat: "115.00", vatTotal: "15.00",
      invoiceHash: row.invoiceHash, signature,
    });
    expect(xml).toContain('<cbc:InvoiceTypeCode name="0200000">388</cbc:InvoiceTypeCode>');
    expect(xml).toContain("<cbc:DocumentCurrencyCode>SAR</cbc:DocumentCurrencyCode>");
    expect(xml).toContain("<cbc:RegistrationName>مطعم الاختبار</cbc:RegistrationName>");
  });

  it("records the issue in the tenant's audit trail", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [row] = await rowsOf(pos.tenantId);
    const events = await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "zatca.document.issued"), eq(auditEvents.entityId, row.id))));
    expect(events).toHaveLength(1);
  });

  it("chains the next invoice to the hash of the one before it", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await ringSale(pos);
    const [first, second] = await rowsOf(pos.tenantId);
    expect(second).toMatchObject({ icv: 2, previousInvoiceHash: first.invoiceHash });
    expect(second.uuid).not.toBe(first.uuid);
  });

  it("creates no ETA document, and an Egyptian sale creates no ZATCA one", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    expect(await withTenant(pos.tenantId, (tx) => tx.select().from(etaSubmissions))).toHaveLength(0);

    const eg = await seedPosContext("owner");
    await openShiftForCtx(eg.ctx);
    await activateFiscal(eg.tenantId);
    await recordSale(eg.ctx, {
      clientOrderId: "eg-1", lines: [{ productId: eg.productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: eg.total, payments: [{ clientPaymentId: "eg-1-p", method: "cash", amount: eg.total, tenderedAmount: eg.total }],
    });
    expect(await rowsOf(eg.tenantId)).toHaveLength(0);
  });

  it("issues nothing while the registration is not active", async () => {
    const pos = await seedSaudiPos({ activation: "pending" });
    await ringSale(pos);
    expect(await rowsOf(pos.tenantId)).toHaveLength(0);
  });

  it("still completes when the invoice cannot be built, without consuming a counter", async () => {
    const pos = await seedSaudiPos();
    await setVatEnabled(pos.tenantId, false);
    const sale = await ringSale(pos);
    expect(sale.orderId).toBeTruthy();
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "pending", uuid: null, icv: null });
    expect((await unitOf(pos)).lastIcv).toBe(0);
  });
});

describe("the counter under concurrency", () => {
  it("gives simultaneous documents distinct consecutive counters and an unbroken chain", async () => {
    const pos = await seedSaudiPos({ activation: "pending" });
    const sales = [];
    for (let i = 0; i < 6; i++) sales.push(await ringSale(pos));
    await setActivation(pos.tenantId, "active");
    for (const sale of sales) await enqueueZatcaDocument({ tenantId: pos.tenantId }, { kind: "simplified_invoice", orderId: sale.orderId });
    const queued = await rowsOf(pos.tenantId);
    await Promise.all(queued.map((row) => finalizeZatcaSubmission(pos.tenantId, row.id)));

    const signed = (await rowsOf(pos.tenantId)).sort((a, b) => a.icv! - b.icv!);
    expect(signed.map((row) => row.icv)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(signed[0].previousInvoiceHash).toBe(GENESIS_PREVIOUS_INVOICE_HASH);
    for (let i = 1; i < signed.length; i++) expect(signed[i].previousInvoiceHash).toBe(signed[i - 1].invoiceHash);
    expect(await unitOf(pos)).toMatchObject({ lastIcv: 6, lastInvoiceHash: signed[5].invoiceHash });
  });

  it("signs a document once however many times finalization is asked for", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [before] = await rowsOf(pos.tenantId);
    expect((await finalizeZatcaSubmission(pos.tenantId, before.id)).status).toBe("already-finalized");
    const [after] = await rowsOf(pos.tenantId);
    expect(after).toMatchObject({ uuid: before.uuid, icv: 1, invoiceHash: before.invoiceHash });
    expect((await unitOf(pos)).lastIcv).toBe(1);
  });
});

describe("a Saudi refund", () => {
  it("queues a credit note with the refund and issues it against the original invoice", async () => {
    const pos = await seedSaudiPos();
    const sale = await ringSale(pos);
    await fullRefund(pos, sale.orderId, pos.total);
    const rows = await rowsOf(pos.tenantId);
    const note = rows.find((row) => row.kind === "simplified_credit_note")!;
    expect(note).toMatchObject({ status: "pending", orderId: null, uuid: null }); // queued in the refund's transaction
    expect(note.refundId).toBeTruthy();

    await finalizeZatcaSubmission(pos.tenantId, note.id);
    const issued = (await rowsOf(pos.tenantId)).find((row) => row.id === note.id)!;
    expect(issued).toMatchObject({ icv: 2, previousInvoiceHash: rows[0].invoiceHash, invoiceNumber: `${sale.orderNumber}-R1` });
    expect(issued.signedXml).toContain('<cbc:InvoiceTypeCode name="0200000">381</cbc:InvoiceTypeCode>');
    expect(issued.signedXml).toContain(
      `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${sale.orderNumber}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>`,
    );
    expect(issued.signedXml).toContain("<cbc:InstructionNote>");
    expect(invoiceHash(issued.signedXml!)).toBe(issued.invoiceHash);
  });

  it("queues nothing for a sale that never had a ZATCA invoice", async () => {
    const pos = await seedSaudiPos({ activation: "pending" });
    const sale = await ringSale(pos);
    await setActivation(pos.tenantId, "active");
    await fullRefund(pos, sale.orderId, pos.total);
    expect(await rowsOf(pos.tenantId)).toHaveLength(0);
  });
});

describe("drainZatcaSubmissions", () => {
  it("reports a queued invoice and marks it reported", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [queued] = await rowsOf(pos.tenantId);
    const zatca = scriptedZatca(REPORTED);
    const result = await drain(zatca.provider);
    expect(result).toMatchObject({ processed: 1, accepted: 1 });
    expect(zatca.requests).toEqual([{
      invoiceHash: queued.invoiceHash, uuid: queued.uuid, invoice: Buffer.from(queued.signedXml!, "utf8").toString("base64"),
    }]);
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "reported", hasWarnings: false, lastError: null });
    expect(row.acceptedAt).toBeInstanceOf(Date);
    const events = await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "zatca.submission.reported"), eq(auditEvents.entityId, row.id))));
    expect(events).toHaveLength(1);
  });

  it("keeps ZATCA's warnings on a document it accepted with warnings", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const warning = { code: "BR-KSA-98", message: "should be submitted within 24 hours" };
    await drain(scriptedZatca({ status: 202, body: { validationResults: { warningMessages: [warning] }, reportingStatus: "REPORTED" } }).provider);
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "reported", hasWarnings: true });
    expect(row.responseJson).toMatchObject({ httpStatus: 202, validationResults: { warningMessages: [warning] } });
  });

  it("does not submit an accepted document again", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await drain(scriptedZatca(REPORTED).provider);
    const again = scriptedZatca();
    expect(await drain(again.provider)).toMatchObject({ processed: 0 });
    expect(again.requests).toHaveLength(0);
  });

  it("retries the SAME document after a transport failure, and never gives up on it", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [queued] = await rowsOf(pos.tenantId);
    const start = new Date();
    const down = scriptedZatca({ status: 503, body: {} });
    expect(await drain(down.provider, () => start)).toMatchObject({ processed: 1, retrying: 1 });
    const [waiting] = await rowsOf(pos.tenantId);
    expect(waiting).toMatchObject({ status: "pending", attempts: 1, uuid: queued.uuid, icv: 1 });
    expect(waiting.lastError).toContain("503");
    expect(waiting.nextAttemptAt.getTime()).toBeGreaterThan(start.getTime());

    // Not due yet: nothing is sent.
    expect(await drain(scriptedZatca().provider, () => start)).toMatchObject({ processed: 0 });

    await withTenant(pos.tenantId, (tx) => tx.update(zatcaSubmissions).set({ nextAttemptAt: new Date(0), attempts: 40 }));
    const up = scriptedZatca(REPORTED);
    await drain(up.provider);
    expect(up.requests[0]).toEqual(down.requests[0]);
    expect((await rowsOf(pos.tenantId))[0].status).toBe("reported");
  });

  it("marks a rejected document rejected, tells the owner, and leaves its counter in the chain", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const errors = [{ code: "BR-KSA-37", message: "The seller address building number must contain 4 digits." }];
    await drain(scriptedZatca({ status: 400, body: { validationResults: { errorMessages: errors }, reportingStatus: "NOT_REPORTED" } }).provider);
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "rejected", icv: 1 });
    expect(row.lastError).toContain("BR-KSA-37");
    expect((await unitOf(pos)).lastIcv).toBe(1);
    const alerts = await withTenant(pos.tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, row.id)));
    expect(alerts.length).toBeGreaterThan(0);
  });

  it("answers a rejection with a NEW document: new UUID, new counter, chained past the rejected one", async () => {
    const pos = await seedSaudiPos();
    const sale = await ringSale(pos);
    await drain(scriptedZatca({ status: 400, body: { reportingStatus: "NOT_REPORTED" } }).provider);
    const [rejected] = await rowsOf(pos.tenantId);

    const correctedId = await enqueueCorrectedZatcaDocument({ tenantId: pos.tenantId }, rejected.id);
    expect(correctedId).toBeTruthy();
    // A second request while the first correction is live changes nothing.
    expect(await enqueueCorrectedZatcaDocument({ tenantId: pos.tenantId }, rejected.id)).toBeNull();
    await finalizeZatcaSubmission(pos.tenantId, correctedId!);

    const rows = await rowsOf(pos.tenantId);
    const corrected = rows.find((row) => row.id === correctedId)!;
    expect(corrected).toMatchObject({
      supersedesId: rejected.id, orderId: sale.orderId, icv: 2, previousInvoiceHash: rejected.invoiceHash,
      invoiceNumber: `${sale.orderNumber}-C1`,
    });
    expect(corrected.uuid).not.toBe(rejected.uuid);
    expect(rows.find((row) => row.id === rejected.id)).toMatchObject({ status: "rejected", icv: 1, uuid: rejected.uuid });
  });

  it("audits the decision to issue a corrected document", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await drain(scriptedZatca({ status: 400, body: { reportingStatus: "NOT_REPORTED" } }).provider);
    const [rejected] = await rowsOf(pos.tenantId);
    const correctedId = await enqueueCorrectedZatcaDocument({ tenantId: pos.tenantId }, rejected.id, { actorUserId: pos.managerId });
    const events = await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "zatca.submission.correction_requested"), eq(auditEvents.entityId, correctedId!))));
    expect(events).toHaveLength(1);
    expect(events[0].actorUserId).toBe(pos.managerId);
  });

  it("refuses to supersede a document ZATCA did not reject", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [row] = await rowsOf(pos.tenantId);
    await expect(enqueueCorrectedZatcaDocument({ tenantId: pos.tenantId }, row.id)).rejects.toThrow(/rejected/);
  });

  it("fails a document for good when ZATCA refuses the unit's certificate, and tells the owner", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    expect(await drain(scriptedZatca({ status: 401, body: {} }).provider)).toMatchObject({ failed: 1 });
    const [row] = await rowsOf(pos.tenantId);
    expect(row.status).toBe("failed");
    expect(row.lastError).toContain("zatca-credentials-refused");
    expect(await drain(scriptedZatca().provider)).toMatchObject({ processed: 0 });
  });

  it("fails an unbuildable sale without spending a counter on it", async () => {
    const pos = await seedSaudiPos();
    await setVatEnabled(pos.tenantId, false);
    await ringSale(pos);
    const zatca = scriptedZatca();
    expect(await drain(zatca.provider)).toMatchObject({ failed: 1 });
    expect(zatca.requests).toHaveLength(0);
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "failed", icv: null });
    expect(row.lastError).toContain("zatca-vat-disabled");
    expect((await unitOf(pos)).lastIcv).toBe(0);
  });

  it("issues and reports the credit note a refund queued", async () => {
    const pos = await seedSaudiPos();
    const sale = await ringSale(pos);
    await fullRefund(pos, sale.orderId, pos.total);
    const zatca = scriptedZatca(REPORTED, REPORTED);
    expect(await drain(zatca.provider)).toMatchObject({ processed: 2, accepted: 2 });
    expect((await rowsOf(pos.tenantId)).map((row) => [row.kind, row.status, row.icv])).toEqual([
      ["simplified_invoice", "reported", 1], ["simplified_credit_note", "reported", 2],
    ]);
  });

  it("tells the owner once when a document is close to the 24-hour reporting window", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const later = () => new Date(Date.now() + 21 * 60 * 60 * 1000);
    await drain(scriptedZatca({ status: 503, body: {} }).provider, later);
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaSubmissions).set({ nextAttemptAt: new Date(0) }));
    await drain(scriptedZatca({ status: 503, body: {} }).provider, later);
    const [row] = await rowsOf(pos.tenantId);
    expect(row.lateNotifiedAt).toBeInstanceOf(Date);
    const alerts = await withTenant(pos.tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, row.id)));
    expect(alerts).toHaveLength(1);
  });

  it("picks up a paid sale placed after activation that has no document yet", async () => {
    const pos = await seedSaudiPos({ activation: "pending" });
    const sale = await ringSale(pos);
    // As if the tenant had been activated an hour ago and this sale's enqueue was lost.
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaTenantConfig)
      .set({ activationStatus: "active", activatedAt: new Date(Date.now() - 60 * 60 * 1000) }));
    const zatca = scriptedZatca(REPORTED);
    const result = await drainZatcaSubmissions({ provider: zatca.provider, reconcileAfterMs: 0 });
    expect(result).toMatchObject({ reconciled: 1, accepted: 1 });
    expect((await rowsOf(pos.tenantId))[0]).toMatchObject({ orderId: sale.orderId, status: "reported" });
  });

  it("does not retroactively invoice a sale placed before the tenant was activated", async () => {
    const pos = await seedSaudiPos({ activation: "pending" });
    await ringSale(pos);
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaTenantConfig)
      .set({ activationStatus: "active", activatedAt: new Date(Date.now() + 1000) }));
    const result = await drainZatcaSubmissions({ provider: scriptedZatca().provider, reconcileAfterMs: 0 });
    expect(result).toMatchObject({ reconciled: 0, processed: 0 });
    expect(await rowsOf(pos.tenantId)).toHaveLength(0);
  });
});
