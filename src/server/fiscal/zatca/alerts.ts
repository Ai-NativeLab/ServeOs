import type { Tx } from "@/db/with-tenant";
import { notifyFiscalFailure } from "../effects";
import { zatcaOwnerAlerts } from "./schema";
import { ksaDateTime } from "./map-order";

/**
 * What the OWNER is told about each cause, in the owner's terms.
 *
 * Deliberately separate from an error's own message. Error text is written for
 * whoever debugs the deployment and names things an owner cannot act on and
 * should not be shown — environment key names above all. Notifications and
 * audit metadata carry the CODE and the text below, never the raw message; the
 * raw message stays in `zatca_submissions.last_error` for support.
 *
 * A cause with no entry falls back to `DEFAULT_MESSAGE`, so a new error code can
 * never leak its technical text by omission.
 */
type OwnerMessage = { title: string; body: string };

const DEFAULT_MESSAGE: OwnerMessage = {
  title: "ZATCA tax invoices need attention",
  body: "Some tax invoices could not be issued or sent to ZATCA. Open the Fiscal page to see which, and contact support if the cause is not clear.",
};

const OWNER_MESSAGES: Readonly<Record<string, OwnerMessage>> = {
  "zatca-rejected": {
    title: "ZATCA rejected a tax document",
    body: "ZATCA refused one or more tax documents today. The sales stand. Open the Fiscal page to read ZATCA's reasons, correct the cause, and issue corrected documents — a rejected document keeps its number and cannot be re-sent.",
  },
  "zatca-late": {
    title: "Tax invoices are close to ZATCA's 24-hour reporting deadline",
    body: "One or more simplified tax invoices have not reached ZATCA yet and must be reported within 24 hours of being issued. ServeOS keeps trying; check the ZATCA connection and the device certificate on the Fiscal page.",
  },
  "zatca-credentials-refused": {
    title: "ZATCA is refusing this device's certificate",
    body: "ZATCA did not accept the device certificate, so invoices are being issued but not reported. The certificate may have expired or been revoked. Renew it on the Fiscal page; waiting invoices are sent automatically afterwards.",
  },
  "zatca-unit-not-active": {
    title: "The ZATCA device is not active",
    body: "Tax invoices cannot be issued until the ZATCA device finishes onboarding or is renewed. Sales continue; their invoices are issued automatically once the device is active.",
  },
  "zatca-retired-certificate-expired": {
    title: "Tax invoices from a retired device were never reported",
    body: "A retired device issued tax invoices that did not reach ZATCA before its certificate expired, so they cannot be sent with it any more. They are listed on the Fiscal page. Speak to your tax adviser about reporting them; ServeOS support can help.",
  },
  "zatca-retired-certificate-refused": {
    title: "ZATCA no longer accepts a retired device's certificate",
    body: "A retired device issued tax invoices that have not reached ZATCA, and ZATCA no longer accepts that device's certificate — it may have been revoked in the Fatoora portal — so they cannot be sent with it. They are listed on the Fiscal page. Speak to your tax adviser about reporting them; ServeOS support can help.",
  },
  "zatca-no-unit": {
    title: "No ZATCA device is set up",
    body: "Tax invoices cannot be issued because no ZATCA device has been onboarded. Complete onboarding on the Fiscal page; waiting invoices are issued automatically afterwards.",
  },
  "zatca-delivery-fee-undecided": {
    title: "Delivery orders are waiting for a VAT decision",
    body: "Orders with a delivery fee cannot be invoiced until you choose how VAT applies to delivery fees in the ZATCA settings. They are invoiced automatically once you choose.",
  },
  "zatca-vat-disabled": {
    title: "Sales without VAT cannot be invoiced",
    body: "One or more sales were made with VAT switched off, and a ZATCA tax invoice cannot be issued for them. Turn 15% VAT on in the tax settings; contact support about the affected sales listed on the Fiscal page.",
  },
  "zatca-irreconcilable": {
    title: "A sale's figures do not add up to a tax invoice",
    body: "One or more sales have stored amounts that cannot be turned into a valid tax invoice. They are listed on the Fiscal page; contact support.",
  },
  "zatca-original-invoice-not-issued": {
    title: "A refund's credit note is waiting on its invoice",
    body: "A credit note could not be issued because the tax invoice it refers to was never issued. Resolve the invoice first (it is listed on the Fiscal page), then retry the credit note.",
  },
  "zatca-unexpected": {
    title: "Tax invoices hit an unexpected problem",
    body: "One or more tax invoices could not be issued or sent because of an unexpected error in ServeOS, not because of anything you did. ServeOS keeps retrying. They are listed on the Fiscal page — please contact ServeOS support so it can be fixed.",
  },
  "zatca-server-setup": {
    title: "ZATCA cannot be reached with the current server setup",
    body: "Tax invoices are waiting because the ServeOS deployment is missing a setting ZATCA needs. This needs ServeOS support, not a change on your side; invoices are sent automatically once it is fixed.",
  },
};

/** Codes whose real cause is deployment configuration: the owner is told one
 *  thing ("contact support") whichever key is missing. */
const SERVER_SETUP_CODES: ReadonlySet<string> = new Set([
  "zatca-kek-missing", "zatca-kek-length", "zatca-kek-id", "zatca-secret-unreadable", "zatca-secret-format",
  "zatca-api-base-missing", "zatca-archive-not-configured", "zatca-api-version",
]);

/** The cause an alert is filed (and de-duplicated) under. */
export function alertCause(code: string): string {
  return SERVER_SETUP_CODES.has(code) ? "zatca-server-setup" : code;
}

export function ownerMessage(code: string): OwnerMessage {
  return OWNER_MESSAGES[alertCause(code)] ?? DEFAULT_MESSAGE;
}

/**
 * Notifies the owner about a cause AT MOST ONCE PER SAUDI CALENDAR DAY, however
 * many documents it affects. Inserting the ledger row is what grants the right
 * to notify, so two drains racing on the same cause send one alert.
 *
 * Runs on the caller's transaction: the alert commits with the state change
 * that caused it, or not at all.
 */
export async function notifyZatcaOnce(
  tx: Tx, tenantId: string, code: string, at: Date, subject: { submissionId: string },
): Promise<boolean> {
  const cause = alertCause(code);
  const granted = await tx.insert(zatcaOwnerAlerts)
    .values({ tenantId, cause, day: ksaDateTime(at).date })
    .onConflictDoNothing({ target: [zatcaOwnerAlerts.tenantId, zatcaOwnerAlerts.cause, zatcaOwnerAlerts.day] })
    .returning({ id: zatcaOwnerAlerts.id });
  if (granted.length === 0) return false;
  const message = ownerMessage(code);
  await notifyFiscalFailure({ tenantId }, {
    title: message.title,
    body: message.body,
    entityType: "zatca_submission",
    entityId: subject.submissionId,
    targets: [{ role: "owner" }],
    channels: ["in_app"],
  }, tx);
  return true;
}
