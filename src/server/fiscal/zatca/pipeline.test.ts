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
import { setServiceChargeRate, setVatEnabled } from "@/server/tenancy/settings";
import { zatcaEgsUnits, zatcaSubmissions, zatcaTenantConfig } from "./schema";
import {
  enqueueCorrectedZatcaDocument, enqueueZatcaDocument, isZatcaEnabled, requeueZatcaSubmission, wakeWaitingZatcaSubmissions,
} from "./zatca-enqueue";
import { MAX_DEFERRALS } from "./zatca-outcomes";
import { orders } from "@/server/ordering/schema";
import { ksaDateTime } from "./map-order";
import { getZatcaSaleInvoice, listZatcaAttention, zatcaTillState } from "./read-model";
import { updateProduct } from "@/server/catalog/service";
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
const alertsOf = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(notifications));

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
    // The reason is on the row at once, so the receipt being printed can say so.
    expect(row).toMatchObject({ status: "failed", problemCode: "zatca-vat-disabled", uuid: null, icv: null });
    expect((await unitOf(pos)).lastIcv).toBe(0);
  });

  it("is dated when the invoice is issued, not when the order was placed — a web order paid 30 hours later", async () => {
    const pos = await seedSaudiPos({ activation: "pending" });
    const sale = await ringSale(pos);
    const placedAt = new Date(Date.now() - 30 * 60 * 60 * 1000);
    // A web order placed 30 hours ago and still unpaid; the tenant was live throughout.
    await withTenant(pos.tenantId, async (tx) => {
      await tx.update(orders).set({ channel: "web", placedAt, paymentStatus: "unpaid" }).where(eq(orders.id, sale.orderId));
      await tx.update(zatcaTenantConfig).set({ activationStatus: "active", activatedAt: new Date(placedAt.getTime() - 60_000) });
    });
    // Unpaid: no tax invoice exists yet.
    expect(await drainZatcaSubmissions({ provider: scriptedZatca().provider, reconcileAfterMs: 0 })).toMatchObject({ reconciled: 0 });

    await withTenant(pos.tenantId, (tx) => tx.update(orders).set({ paymentStatus: "paid" }).where(eq(orders.id, sale.orderId)));
    const before = new Date();
    const zatca = scriptedZatca(REPORTED);
    expect(await drainZatcaSubmissions({ provider: zatca.provider, reconcileAfterMs: 0 })).toMatchObject({ reconciled: 1, accepted: 1 });

    const [row] = await rowsOf(pos.tenantId);
    const issued = ksaDateTime(row.issuedAt!);
    expect(row.issuedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(row.signedXml).toContain(`<cbc:IssueDate>${issued.date}</cbc:IssueDate><cbc:IssueTime>${issued.time}</cbc:IssueTime>`);
    expect(row.signedXml).not.toContain(`<cbc:IssueDate>${ksaDateTime(placedAt).date}</cbc:IssueDate>`);
    expect(decodeQr(row.qrPayload!).timestamp).toBe(`${issued.date}T${issued.time}`);
    // Issued a moment ago: 30 hours since PLACEMENT is not lateness.
    expect(row.lateNotifiedAt).toBeNull();
    expect(await alertsOf(pos.tenantId)).toHaveLength(0);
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

describe("the counter when signing fails part-way", () => {
  it("rolls the sequence head back with the document, so the counter is neither spent nor skipped", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [first] = await rowsOf(pos.tenantId);

    await setActivation(pos.tenantId, "pending");
    const second = await ringSale(pos);
    await setActivation(pos.tenantId, "active");
    await enqueueZatcaDocument({ tenantId: pos.tenantId }, { kind: "simplified_invoice", orderId: second.orderId });
    const queued = (await rowsOf(pos.tenantId)).find((row) => row.orderId === second.orderId)!;

    // Signing reaches its last write — after the head has been advanced — and
    // that write fails (a UUID that already exists).
    await expect(finalizeZatcaSubmission(pos.tenantId, queued.id, { uuid: () => first.uuid! })).rejects.toThrow();
    expect(await unitOf(pos)).toMatchObject({ lastIcv: 1, lastInvoiceHash: first.invoiceHash });
    expect((await rowsOf(pos.tenantId)).find((row) => row.id === queued.id)).toMatchObject({ uuid: null, icv: null, signedXml: null });

    // The next attempt takes exactly the counter the failed one would have had.
    await finalizeZatcaSubmission(pos.tenantId, queued.id);
    expect((await rowsOf(pos.tenantId)).find((row) => row.id === queued.id))
      .toMatchObject({ icv: 2, previousInvoiceHash: first.invoiceHash });
    expect((await unitOf(pos)).lastIcv).toBe(2);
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
    expect(waiting.problemCode).toBe("zatca-transport");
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

  it("keeps a document ZATCA will not authenticate in the queue, and sends it by itself once the certificate works", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [signed] = await rowsOf(pos.tenantId);
    const refused = scriptedZatca({ status: 401, body: {} });
    expect(await drain(refused.provider)).toMatchObject({ processed: 1, blocked: 1, failed: 0 });
    const [waiting] = await rowsOf(pos.tenantId);
    // Not terminal, and nothing about the document has changed.
    expect(waiting).toMatchObject({
      status: "pending", problemCode: "zatca-credentials-refused", uuid: signed.uuid, icv: 1, signedXml: signed.signedXml,
    });
    expect(await alertsOf(pos.tenantId)).toHaveLength(1);
    // It is not hammered: nothing is sent until its recheck is due…
    expect(await drain(scriptedZatca().provider)).toMatchObject({ processed: 0 });
    // …and when the recheck comes with a working certificate, it simply goes.
    const healthy = scriptedZatca(REPORTED);
    expect(await drain(healthy.provider, () => new Date(Date.now() + 31 * 60 * 1000))).toMatchObject({ accepted: 1 });
    expect(healthy.requests[0]).toEqual(refused.requests[0]);
    expect((await rowsOf(pos.tenantId))[0]).toMatchObject({ status: "reported", problemCode: null });
  });

  it("lets the owner re-queue a waiting document, and wakes waiting documents when the setup is repaired", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await ringSale(pos);
    await drain(scriptedZatca({ status: 401, body: {} }, { status: 401, body: {} }).provider);
    const [one, two] = await rowsOf(pos.tenantId);

    expect(await requeueZatcaSubmission({ tenantId: pos.tenantId }, one.id, { actorUserId: pos.managerId })).toBe(true);
    const events = await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "zatca.submission.requeued"), eq(auditEvents.entityId, one.id))));
    expect(events).toHaveLength(1);
    expect(await drain(scriptedZatca(REPORTED).provider)).toMatchObject({ processed: 1, accepted: 1 });

    expect(await wakeWaitingZatcaSubmissions({ tenantId: pos.tenantId })).toBe(1);
    expect(await drain(scriptedZatca(REPORTED).provider)).toMatchObject({ processed: 1, accepted: 1 });
    expect((await rowsOf(pos.tenantId)).map((row) => [row.id, row.status, row.icv])).toEqual([
      [one.id, "reported", 1], [two.id, "reported", 2],
    ]);
    // A reported document is not something to re-queue.
    expect(await requeueZatcaSubmission({ tenantId: pos.tenantId }, one.id)).toBe(false);
  });

  it("waits — without naming server settings to the owner — when the deployment cannot open the device's secret", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    delete process.env.ZATCA_KEK_TEST;
    expect(await drain(scriptedZatca().provider)).toMatchObject({ blocked: 1 });
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "pending", problemCode: "zatca-kek-missing" });
    const alerts = await alertsOf(pos.tenantId);
    expect(alerts).toHaveLength(1);
    expect(`${alerts[0].title} ${alerts[0].body}`).not.toMatch(/ZATCA_|KEK|env/i);
  });

  it("does not let a tenant's stuck documents crowd out the ones that can go", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await ringSale(pos);
    await ringSale(pos);
    const [, , third] = await rowsOf(pos.tenantId);
    // A batch of two: the two oldest are refused and go to the back of the queue.
    expect(await drainZatcaSubmissions({
      provider: scriptedZatca({ status: 401, body: {} }, { status: 401, body: {} }).provider, reconcile: false, limit: 2,
    })).toMatchObject({ blocked: 2 });
    // Two hours on all three are due. The one that has not had a turn goes first.
    const later = scriptedZatca(REPORTED, { status: 401, body: {} });
    await drainZatcaSubmissions({
      provider: later.provider, reconcile: false, limit: 2, now: () => new Date(Date.now() + 2 * 60 * 60 * 1000),
    });
    expect(later.requests[0].uuid).toBe(third.uuid);
    expect((await rowsOf(pos.tenantId)).find((row) => row.id === third.id)?.status).toBe("reported");
  });

  it("still reports what a retired device signed, while the device signs nothing new", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const [signed] = await rowsOf(pos.tenantId);
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "retired" }));

    const zatca = scriptedZatca(REPORTED);
    expect(await drain(zatca.provider)).toMatchObject({ processed: 1, accepted: 1 });
    expect(zatca.requests[0].uuid).toBe(signed.uuid);
    expect((await rowsOf(pos.tenantId))[0]).toMatchObject({ status: "reported", icv: 1 });

    // A sale after retirement is not signed by the retired device.
    await ringSale(pos);
    const later = (await rowsOf(pos.tenantId))[1];
    expect(later).toMatchObject({ status: "pending", uuid: null, icv: null });
    expect(later.problemCode).toMatch(/zatca-(unit-not-active|no-unit)/);
    expect((await unitOf(pos)).lastIcv).toBe(1);
  });

  it("surfaces documents a retired device signed once its certificate can no longer be used", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits)
      .set({ status: "retired", certificateNotAfter: new Date(Date.now() - 24 * 60 * 60 * 1000) }));
    const zatca = scriptedZatca();
    expect(await drain(zatca.provider)).toMatchObject({ blocked: 1 });
    expect(zatca.requests).toHaveLength(0);
    expect((await rowsOf(pos.tenantId))[0]).toMatchObject({ status: "pending", problemCode: "zatca-retired-certificate-expired", icv: 1 });
    expect((await alertsOf(pos.tenantId))[0].body).toMatch(/retired device/i);
    expect((await listZatcaAttention(pos.tenantId)).map((entry) => entry.problemCode)).toEqual(["zatca-retired-certificate-expired"]);
  });

  it("says so when ZATCA refuses a retired device's certificate — there is nothing left to renew", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "retired" }));
    // Revoked in the Fatoora portal before its invoices were through, say.
    expect(await drain(scriptedZatca({ status: 401, body: {} }).provider)).toMatchObject({ blocked: 1 });
    expect((await rowsOf(pos.tenantId))[0]).toMatchObject({ status: "pending", problemCode: "zatca-retired-certificate-refused", icv: 1 });
    const [alert] = await alertsOf(pos.tenantId);
    expect(alert.body).toMatch(/retired device/i);
    expect(alert.body).not.toMatch(/renew/i);
    const [entry] = await listZatcaAttention(pos.tenantId);
    expect(entry).toMatchObject({ problemCode: "zatca-retired-certificate-refused", issued: true });
    expect(entry.ownerMessage).toMatch(/retired device/i);
  });

  it("issues an invoice whose amount payable is what an older till rang, with the cent stated as rounding", async () => {
    const pos = await seedSaudiPos();
    await updateProduct(pos.tenantId, pos.productId, { basePrice: "1.5" });
    // An older till, offline: 15% of 1.50 rounded the old way is 0.22, total 1.72.
    await recordSale(pos.ctx, {
      clientOrderId: "older-till", lines: [{ productId: pos.productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: 1.72, payments: [{ clientPaymentId: "older-till-p", method: "cash", amount: 1.72, tenderedAmount: 1.72 }],
      replay: { occurredAt: new Date(Date.now() - 60_000), lineSnapshots: [{ productId: pos.productId, productNameEn: "Margherita", productNameAr: "مارجريتا", unitPrice: 1.5, quantity: 1, lineTotal: 1.5 }] },
    });
    const [row] = await rowsOf(pos.tenantId);
    expect(row.uuid).toBeTruthy();
    // ZATCA's own arithmetic on the document (1.50 + 0.23), and what was actually paid.
    expect(row.signedXml).toContain('<cbc:TaxInclusiveAmount currencyID="SAR">1.73</cbc:TaxInclusiveAmount>');
    expect(row.signedXml).toContain('<cbc:PayableRoundingAmount currencyID="SAR">-0.01</cbc:PayableRoundingAmount>');
    expect(row.signedXml).toContain('<cbc:PayableAmount currencyID="SAR">1.72</cbc:PayableAmount>');
  });

  it("issues the invoice for an older till's sale that is two cents apart — service charge and VAT both rounded", async () => {
    const pos = await seedSaudiPos();
    await setServiceChargeRate(pos.tenantId, 10);
    await updateProduct(pos.tenantId, pos.productId, { basePrice: "40.15" });
    // Old till: charge 4.01, VAT 6.62, total 50.78 (the server would now say 50.80).
    await recordSale(pos.ctx, {
      clientOrderId: "older-till-two-steps", lines: [{ productId: pos.productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: 50.78, payments: [{ clientPaymentId: "older-till-two-steps-p", method: "cash", amount: 50.78, tenderedAmount: 50.78 }],
      replay: { occurredAt: new Date(Date.now() - 60_000), lineSnapshots: [{ productId: pos.productId, productNameEn: "Margherita", productNameAr: "مارجريتا", unitPrice: 40.15, quantity: 1, lineTotal: 40.15 }] },
    });
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "pending", problemCode: null, icv: 1 });
    // The stored charge is its own line, so the rule's VAT on 44.16 is the 6.62 that was paid: no rounding amount at all.
    expect(row.signedXml).toContain('<cbc:TaxExclusiveAmount currencyID="SAR">44.16</cbc:TaxExclusiveAmount>');
    expect(row.signedXml).toContain('<cbc:TaxInclusiveAmount currencyID="SAR">50.78</cbc:TaxInclusiveAmount>');
    expect(row.signedXml).toContain('<cbc:PayableAmount currencyID="SAR">50.78</cbc:PayableAmount>');
    expect(row.signedXml).not.toContain("PayableRoundingAmount");
  });

  it("credits such a sale for what was paid, and the credit note is issued, not refused", async () => {
    const pos = await seedSaudiPos();
    await updateProduct(pos.tenantId, pos.productId, { basePrice: "1.5" });
    const sale = await recordSale(pos.ctx, {
      clientOrderId: "older-till-refunded", lines: [{ productId: pos.productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: 1.72, payments: [{ clientPaymentId: "older-till-refunded-p", method: "cash", amount: 1.72, tenderedAmount: 1.72 }],
      replay: { occurredAt: new Date(Date.now() - 60_000), lineSnapshots: [{ productId: pos.productId, productNameEn: "Margherita", productNameAr: "مارجريتا", unitPrice: 1.5, quantity: 1, lineTotal: 1.5 }] },
    });
    await fullRefund(pos, sale.orderId, 1.72);
    expect(await drain(scriptedZatca(REPORTED, REPORTED).provider)).toMatchObject({ processed: 2, accepted: 2 });
    const note = (await rowsOf(pos.tenantId)).find((row) => row.kind === "simplified_credit_note")!;
    expect(note).toMatchObject({ status: "reported", problemCode: null });
    expect(note.signedXml).toContain('<cbc:PayableAmount currencyID="SAR">1.72</cbc:PayableAmount>');
    // The same split as the invoice it reverses: 1.50 + 0.23, less the cent.
    expect(note.signedXml).toContain('<cbc:TaxInclusiveAmount currencyID="SAR">1.73</cbc:TaxInclusiveAmount>');
    expect(note.signedXml).toContain('<cbc:PayableRoundingAmount currencyID="SAR">-0.01</cbc:PayableRoundingAmount>');
  });

  it("does not mistake an unexpected error for a transport failure, and surfaces it after a few attempts", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    // Not a ZatcaTransportError: a bug or bad data somewhere in the path.
    const broken = () => scriptedZatca(new Error("cannot read properties of undefined"));
    expect(await drain(broken().provider)).toMatchObject({ processed: 1, unexpected: 1, retrying: 0 });
    let [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "pending", problemCode: "zatca-unexpected", attempts: 1, icv: 1 });
    // Quiet at first: one odd failure is not worth waking the owner for…
    expect(await alertsOf(pos.tenantId)).toHaveLength(0);
    expect(await listZatcaAttention(pos.tenantId)).toHaveLength(0);

    for (let attempt = 2; attempt <= 3; attempt++) {
      await withTenant(pos.tenantId, (tx) => tx.update(zatcaSubmissions).set({ nextAttemptAt: new Date(0) }));
      await drain(broken().provider);
    }
    // …but it does not loop in silence: after three it is the owner's to see.
    [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "pending", problemCode: "zatca-unexpected", attempts: 3 });
    expect((await alertsOf(pos.tenantId)).map((alert) => alert.title)).toEqual(["Tax invoices hit an unexpected problem"]);
    expect((await listZatcaAttention(pos.tenantId)).map((entry) => entry.problemCode)).toEqual(["zatca-unexpected"]);
    // Still retried — and it goes through once whatever was wrong is fixed.
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaSubmissions).set({ nextAttemptAt: new Date(0) }));
    expect(await drain(scriptedZatca(REPORTED).provider)).toMatchObject({ accepted: 1 });
  });

  it("puts the unexpected failure in the audit trail once, when it is surfaced — by its code, never the error text", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const broken = () => scriptedZatca(new Error("cannot read ZATCA_KEK_TEST of undefined"));
    const unexpectedEvents = () => withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, "zatca.submission.unexpected")));
    for (let attempt = 1; attempt <= 4; attempt++) {
      await withTenant(pos.tenantId, (tx) => tx.update(zatcaSubmissions).set({ nextAttemptAt: new Date(0) }));
      await drain(broken().provider);
      // Nothing while it is still quiet; one event from the third attempt, and no more after it.
      expect(await unexpectedEvents()).toHaveLength(attempt < 3 ? 0 : 1);
    }
    const [row] = await rowsOf(pos.tenantId);
    const [event] = await unexpectedEvents();
    expect(event).toMatchObject({ entityType: "zatca_submission", entityId: row.id, actorType: "system" });
    expect(event.metadata).toEqual({ kind: "simplified_invoice", problemCode: "zatca-unexpected", attempts: 3 });
    expect(JSON.stringify(event)).not.toMatch(/ZATCA_KEK|cannot read/);
  });

  it("flags an unexpectedly failing document against the 24-hour window like any other", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await drain(scriptedZatca(new Error("boom")).provider, () => new Date(Date.now() + 21 * 60 * 60 * 1000));
    expect((await rowsOf(pos.tenantId))[0].lateNotifiedAt).toBeInstanceOf(Date);
  });

  describe("the production gate", () => {
    const useProduction = (tenantId: string) =>
      withTenant(tenantId, (tx) => tx.update(zatcaTenantConfig).set({ environment: "production" }));
    const env = (values: Record<string, string | undefined>) => {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    const OPEN = { ZATCA_ARCHIVE_TARGET: "s3://ksa-archive/invoices", ZATCA_API_BASE_PRODUCTION: "https://zatca.test/core" };
    const CLOSED = { ZATCA_ARCHIVE_TARGET: undefined, ZATCA_API_BASE_PRODUCTION: "https://zatca.test/core" };

    it("never signs a production invoice that could not be reported and archived, and issues it once the gate opens", async () => {
      const pos = await seedSaudiPos();
      await useProduction(pos.tenantId);
      env(CLOSED);
      try {
        const sale = await ringSale(pos);
        // Not signed: no invoice exists to hand the customer, and no counter was spent.
        let [row] = await rowsOf(pos.tenantId);
        expect(row).toMatchObject({ status: "pending", uuid: null, icv: null, problemCode: "zatca-archive-not-configured" });
        expect((await unitOf(pos)).lastIcv).toBe(0);
        expect(await getZatcaSaleInvoice(pos.tenantId, sale.orderId)).toMatchObject({ state: "pending", qrPayload: null });
        // The owner is told, in owner terms.
        const alerts = await alertsOf(pos.tenantId);
        expect(alerts).toHaveLength(1);
        expect(`${alerts[0].title} ${alerts[0].body}`).not.toMatch(/ZATCA_[A-Z]|ARCHIVE_TARGET/);
        // The worker does not sign it either.
        expect(await drain(scriptedZatca().provider, () => new Date(Date.now() + 31 * 60 * 1000))).toMatchObject({ blocked: 1 });
        expect((await rowsOf(pos.tenantId))[0].uuid).toBeNull();

        env(OPEN);
        await wakeWaitingZatcaSubmissions({ tenantId: pos.tenantId });
        expect(await drain(scriptedZatca(REPORTED).provider)).toMatchObject({ accepted: 1 });
        [row] = await rowsOf(pos.tenantId);
        expect(row).toMatchObject({ status: "reported", icv: 1 });
      } finally {
        env({ ZATCA_ARCHIVE_TARGET: undefined, ZATCA_API_BASE_PRODUCTION: undefined });
      }
    });

    it("is not opened by a value that is not an archive location", async () => {
      const pos = await seedSaudiPos();
      await useProduction(pos.tenantId);
      env({ ...CLOSED, ZATCA_ARCHIVE_TARGET: "true" });
      try {
        await ringSale(pos);
        expect((await rowsOf(pos.tenantId))[0]).toMatchObject({ uuid: null, problemCode: "zatca-archive-not-configured" });
      } finally {
        env({ ZATCA_ARCHIVE_TARGET: undefined, ZATCA_API_BASE_PRODUCTION: undefined });
      }
    });

    it("when it closes after go-live: stops issuing, holds what is signed, and tells the till", async () => {
      const pos = await seedSaudiPos();
      await useProduction(pos.tenantId);
      env(OPEN);
      try {
        await ringSale(pos); // issued while open
        expect(await zatcaTillState(pos.tenantId)).toBe("issuing");
        env(CLOSED);
        expect(await zatcaTillState(pos.tenantId)).toBe("paused");
        await ringSale(pos); // not issued
        const zatca = scriptedZatca();
        expect(await drain(zatca.provider)).toMatchObject({ blocked: 1 });
        expect(zatca.requests).toHaveLength(0);
        expect((await rowsOf(pos.tenantId)).map((row) => [row.icv, row.problemCode])).toEqual([
          [1, "zatca-archive-not-configured"], [null, "zatca-archive-not-configured"],
        ]);
        expect(await alertsOf(pos.tenantId)).toHaveLength(1);
      } finally {
        env({ ZATCA_ARCHIVE_TARGET: undefined, ZATCA_API_BASE_PRODUCTION: undefined });
      }
    });
  });

  it("alerts the owner once per cause per day, however many documents are affected", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await ringSale(pos);
    await ringSale(pos);
    const rejection = { status: 400, body: { reportingStatus: "NOT_REPORTED" } };
    expect(await drain(scriptedZatca(rejection, rejection, { status: 401, body: {} }).provider))
      .toMatchObject({ rejected: 2, blocked: 1 });
    // Two rejections, one refused certificate: two causes, two alerts.
    expect((await alertsOf(pos.tenantId)).map((alert) => alert.title).sort()).toEqual([
      "ZATCA is refusing this device's certificate", "ZATCA rejected a tax document",
    ]);
  });

  it("leaves an unbuildable sale failed without spending a counter, and never sends it", async () => {
    const pos = await seedSaudiPos();
    await setVatEnabled(pos.tenantId, false);
    await ringSale(pos);
    const zatca = scriptedZatca();
    expect(await drain(zatca.provider)).toMatchObject({ processed: 0 });
    expect(zatca.requests).toHaveLength(0);
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "failed", icv: null, problemCode: "zatca-vat-disabled" });
    expect(row.lastError).toContain("zatca-vat-disabled");
    expect((await unitOf(pos)).lastIcv).toBe(0);
    // Audited by code; the audit trail carries no error text.
    const [event] = await withTenant(pos.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "zatca.submission.failed"), eq(auditEvents.entityId, row.id))));
    expect(event.metadata).toEqual({ kind: "simplified_invoice", problemCode: "zatca-vat-disabled" });
  });

  it("holds a delivery order while the delivery VAT treatment is undecided, and issues it once decided", async () => {
    const pos = await seedSaudiPos({ activation: "pending" });
    const sale = await ringSale(pos);
    await withTenant(pos.tenantId, async (tx) => {
      await tx.update(orders).set({ deliveryFee: "20", total: String(pos.total + 20) }).where(eq(orders.id, sale.orderId));
      await tx.update(zatcaTenantConfig).set({ activationStatus: "active", deliveryFeeVat: "not_decided" });
    });
    await enqueueZatcaDocument({ tenantId: pos.tenantId }, { kind: "simplified_invoice", orderId: sale.orderId });
    expect(await drain(scriptedZatca().provider)).toMatchObject({ blocked: 1, failed: 0 });
    expect((await rowsOf(pos.tenantId))[0]).toMatchObject({ status: "pending", problemCode: "zatca-delivery-fee-undecided", icv: null });

    await withTenant(pos.tenantId, (tx) => tx.update(zatcaTenantConfig).set({ deliveryFeeVat: "standard_inclusive" }));
    await wakeWaitingZatcaSubmissions({ tenantId: pos.tenantId });
    expect(await drain(scriptedZatca(REPORTED).provider)).toMatchObject({ accepted: 1 });
    const [row] = await rowsOf(pos.tenantId);
    expect(row).toMatchObject({ status: "reported", icv: 1 });
    expect(row.signedXml).toContain("<cbc:Name>رسوم التوصيل | Delivery fee</cbc:Name>");
    // The customer's total is untouched: 115.00 + 20.00.
    expect(row.signedXml).toContain('<cbc:PayableAmount currencyID="SAR">135.00</cbc:PayableAmount>');
  });

  it("fails a credit note whose invoice was never issued, instead of waiting on it forever", async () => {
    const pos = await seedSaudiPos();
    await setVatEnabled(pos.tenantId, false);
    const sale = await ringSale(pos); // its invoice fails at the till: VAT is off
    await fullRefund(pos, sale.orderId, 100);
    expect(await drain(scriptedZatca().provider)).toMatchObject({ processed: 1, failed: 1, deferred: 0 });
    const note = (await rowsOf(pos.tenantId)).find((row) => row.kind === "simplified_credit_note")!;
    expect(note).toMatchObject({ status: "failed", problemCode: "zatca-original-invoice-not-issued", icv: null });
  });

  it("lets a credit note wait for its invoice only a bounded number of times", async () => {
    const pos = await seedSaudiPos();
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "suspended" }));
    const sale = await ringSale(pos); // invoice waits: the unit cannot sign
    await fullRefund(pos, sale.orderId, pos.total);
    expect((await rowsOf(pos.tenantId))[0]).toMatchObject({ status: "pending", problemCode: "zatca-unit-not-active", uuid: null });

    expect(await drain(scriptedZatca().provider)).toMatchObject({ processed: 1, deferred: 1 });
    const noteOf = async () => (await rowsOf(pos.tenantId)).find((row) => row.kind === "simplified_credit_note")!;
    const waiting = await noteOf();
    expect(waiting).toMatchObject({ status: "pending", deferrals: 1 });
    expect(waiting.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    await withTenant(pos.tenantId, (tx) => tx.update(zatcaSubmissions)
      .set({ deferrals: MAX_DEFERRALS - 1, nextAttemptAt: new Date(0) }).where(eq(zatcaSubmissions.id, waiting.id)));
    expect(await drain(scriptedZatca().provider)).toMatchObject({ failed: 1 });
    expect(await noteOf()).toMatchObject({ status: "failed", problemCode: "zatca-original-invoice-not-issued" });

    // Repair: the unit is active again. The invoice recovers by itself; the
    // credit note, which gave up, is re-queued by the owner. Neither lost its place.
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "active" }));
    await wakeWaitingZatcaSubmissions({ tenantId: pos.tenantId });
    expect(await drain(scriptedZatca(REPORTED).provider)).toMatchObject({ accepted: 1 });
    expect(await requeueZatcaSubmission({ tenantId: pos.tenantId }, waiting.id)).toBe(true);
    expect(await drain(scriptedZatca(REPORTED).provider)).toMatchObject({ accepted: 1 });
    expect((await rowsOf(pos.tenantId)).map((row) => [row.kind, row.status, row.icv])).toEqual([
      ["simplified_invoice", "reported", 1], ["simplified_credit_note", "reported", 2],
    ]);
  });

  it("stops inside its time budget and hands back what it leased but did not reach", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await ringSale(pos);
    // A clock that advances 100 ms per reading: deadline, tenant, row 1, row 1's
    // pre-call check all pass; row 2's check is past the deadline.
    let elapsed = 0;
    const zatca = scriptedZatca(REPORTED);
    const result = await drainZatcaSubmissions({
      provider: zatca.provider, reconcile: false, budgetMs: 350, clockMs: () => (elapsed += 100),
    });
    expect(result).toMatchObject({ processed: 1, accepted: 1, released: 1 });
    expect(zatca.requests).toHaveLength(1);
    // The released row is due at once, not after its lease would have expired.
    expect(await drain(scriptedZatca(REPORTED).provider)).toMatchObject({ processed: 1, accepted: 1 });
  });

  it("never starts a call to ZATCA it has no time left to record", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    let elapsed = 0;
    const zatca = scriptedZatca();
    // Deadline, tenant and row checks pass; the check just before the call does not.
    const result = await drainZatcaSubmissions({
      provider: zatca.provider, reconcile: false, budgetMs: 250, clockMs: () => (elapsed += 100),
    });
    expect(result).toMatchObject({ processed: 0, released: 1 });
    expect(zatca.requests).toHaveLength(0);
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
