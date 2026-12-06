import type { ChipTier } from "@/components/dashboard/fiscal-chips";
import type { ZatcaDocumentKind, ZatcaEgsStatus, ZatcaSubmissionStatus } from "@/server/fiscal/zatca/schema";
import type { ComplianceCheckResult } from "@/server/fiscal/zatca/zatca-onboarding";

/**
 * Everything the ZATCA dashboard DECIDES, as plain functions beside the
 * components that render it — the house answer to a suite that asserts `.ts`
 * and cannot mount a browser (`components/dashboard/fiscal-chips.ts`).
 *
 * Type-only imports throughout: this file is imported by client components and
 * must pull no server module into the browser bundle.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** A device certificate is flagged this many days before it lapses. */
export const CERTIFICATE_WARNING_DAYS = 30;

export type CertificateExpiry =
  | { state: "none" }
  | { state: "valid"; daysLeft: number }
  | { state: "expiring"; daysLeft: number }
  | { state: "expired"; daysAgo: number };

/**
 * Where a device's certificate stands. `expiring` from 30 days out; `expired`
 * from the instant of `notAfter` — a lapsed certificate is refused by ZATCA, so
 * documents are still issued but stop being reported until it is renewed.
 */
export function certificateExpiry(notAfter: Date | null, now: Date): CertificateExpiry {
  if (!notAfter) return { state: "none" };
  const remaining = notAfter.getTime() - now.getTime();
  if (remaining <= 0) return { state: "expired", daysAgo: Math.floor((now.getTime() - notAfter.getTime()) / DAY_MS) };
  const daysLeft = Math.floor(remaining / DAY_MS);
  return remaining <= CERTIFICATE_WARNING_DAYS * DAY_MS
    ? { state: "expiring", daysLeft }
    : { state: "valid", daysLeft };
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

export function certificateExpiryLabel(expiry: CertificateExpiry): string {
  switch (expiry.state) {
    case "none": return "—";
    case "valid": return `Valid for ${plural(expiry.daysLeft, "day")}`;
    case "expiring": return expiry.daysLeft === 0 ? "Expires today" : `Expires in ${plural(expiry.daysLeft, "day")}`;
    case "expired": return expiry.daysAgo === 0 ? "Expired today" : `Expired ${plural(expiry.daysAgo, "day")} ago`;
  }
}

/** Simplified documents must reach ZATCA within 24 hours of being issued; the
 *  owner is warned at 20 (design spec §12 — the same threshold the read model's
 *  `lateRisk` and the worker's alert use). */
export const REPORTING_WINDOW_HOURS = 24;
export const LATE_WARNING_HOURS = 20;

export type LateReportingWarning = {
  unreportedCount: number;
  /** Whole hours since the oldest unreported document was issued; null when only a row flag is known. */
  oldestHours: number | null;
  /** Whole hours left in the window for the oldest document (0 once it has passed). */
  hoursLeft: number | null;
  pastDeadline: boolean;
  message: string;
};

/**
 * The late-reporting banner, or `null` when there is nothing to warn about.
 *
 * Two sources, either one enough: a listed row the read model already flagged
 * (`lateRisk`), or the oldest unreported document over the WHOLE table being
 * older than 20 hours — the table shows one page, so a late document can sit
 * below it.
 */
export function lateReportingWarning(input: {
  rows: { lateRisk: boolean }[];
  unreported: { count: number; oldestIssuedAt: Date | null };
  now: Date;
}): LateReportingWarning | null {
  const flagged = input.rows.filter((row) => row.lateRisk).length;
  const oldestMs = input.unreported.oldestIssuedAt ? input.now.getTime() - input.unreported.oldestIssuedAt.getTime() : null;
  const oldestLate = oldestMs !== null && oldestMs > LATE_WARNING_HOURS * HOUR_MS;
  if (flagged === 0 && !oldestLate) return null;

  const unreportedCount = Math.max(input.unreported.count, flagged);
  const oldestHours = oldestMs === null ? null : Math.floor(oldestMs / HOUR_MS);
  const pastDeadline = oldestMs !== null && oldestMs > REPORTING_WINDOW_HOURS * HOUR_MS;
  const hoursLeft = oldestMs === null ? null : Math.max(0, Math.ceil((REPORTING_WINDOW_HOURS * HOUR_MS - oldestMs) / HOUR_MS));
  const subject = `${plural(unreportedCount, "tax document")} ${unreportedCount === 1 ? "has" : "have"} been issued but not yet accepted by ZATCA.`;
  const age = oldestHours === null
    ? "At least one was issued more than 20 hours ago; simplified invoices must reach ZATCA within 24 hours of being issued."
    : pastDeadline
      ? `The oldest was issued ${plural(oldestHours, "hour")} ago — past ZATCA's 24-hour reporting window.`
      : `The oldest was issued ${plural(oldestHours, "hour")} ago; simplified invoices must reach ZATCA within 24 hours, so about ${plural(hoursLeft!, "hour")} remain.`;
  return { unreportedCount, oldestHours, hoursLeft, pastDeadline, message: `${subject} ${age}` };
}

/** What the onboarding wizard asks the owner for next. */
export type DeviceStage =
  /** No compliance certificate yet: the only stage that needs the one-time password. */
  | "needs-password"
  /** A compliance certificate exists and the checks have not been run to the end. */
  | "checks-pending"
  /** ZATCA refused at least one compliance document; re-running needs no password. */
  | "checks-failed"
  /** Checks passed; the production certificate was not issued (ZATCA unreachable, say). */
  | "ready-to-activate"
  | "active"
  | "suspended"
  | "retired";

export function deviceStage(status: ZatcaEgsStatus): DeviceStage {
  switch (status) {
    case "draft":
    case "csr_generated": return "needs-password";
    case "compliance_csid": return "checks-pending";
    case "compliance_failed": return "checks-failed";
    case "compliance_passed": return "ready-to-activate";
    case "active": return "active";
    case "suspended": return "suspended";
    case "retired": return "retired";
  }
}

/** Keyed by the enum itself, so a status added to the schema without a label
 *  here is a compile error rather than a blank chip. */
export const UNIT_STATUS: Record<ZatcaEgsStatus, { label: string; tier: ChipTier }> = {
  draft: { label: "Not connected to ZATCA yet", tier: "muted" },
  csr_generated: { label: "Waiting for a one-time password", tier: "amber" },
  compliance_csid: { label: "Compliance checks not finished", tier: "amber" },
  compliance_failed: { label: "Compliance checks failed", tier: "red" },
  compliance_passed: { label: "Checks passed — activation not finished", tier: "amber" },
  active: { label: "Active", tier: "green" },
  suspended: { label: "Suspended — ZATCA is refusing its certificate", tier: "red" },
  retired: { label: "Retired", tier: "slate" },
};

export const DOCUMENT_KIND_LABEL: Record<ZatcaDocumentKind, string> = {
  simplified_invoice: "Simplified tax invoice",
  simplified_credit_note: "Simplified credit note",
  standard_invoice: "Tax invoice",
  standard_credit_note: "Credit note",
};

export const SUBMISSION_STATUS_CHIP: Record<ZatcaSubmissionStatus, ChipTier> = {
  pending: "muted",
  reported: "green",
  cleared: "green",
  rejected: "red",
  failed: "amber",
};

export type FieldErrors = { fields: Record<string, string>; form: string | null };

/**
 * A `ZatcaInputError`'s issues, keyed by field path for the form that shows
 * them. An issue with no path is about the request as a whole.
 */
export function fieldErrors(issues: { path: string; message: string }[]): FieldErrors {
  const fields: Record<string, string> = {};
  const form: string[] = [];
  for (const issue of issues) {
    if (!issue.path) form.push(issue.message);
    else fields[issue.path] = fields[issue.path] ? `${fields[issue.path]}; ${issue.message}` : issue.message;
  }
  return { fields, form: form.length ? form.join("; ") : null };
}

const CHECK_DOCUMENT_LABEL: Record<ComplianceCheckResult["document"], string> = {
  simplified_invoice: "Simplified tax invoice",
  simplified_credit_note: "Simplified credit note",
  simplified_debit_note: "Simplified debit note",
};

/** The compliance documents ZATCA did not accept, each with ZATCA's own reasons. */
export function failedChecks(report: ComplianceCheckResult[] | null): { document: string; messages: string[] }[] {
  return (report ?? []).filter((check) => !check.passed).map((check) => ({
    document: CHECK_DOCUMENT_LABEL[check.document],
    messages: check.messages.length ? check.messages : [`ZATCA gave no reason (HTTP ${check.httpStatus}).`],
  }));
}

/**
 * What every ZATCA dashboard form gets back from its server action. Lives here,
 * in the type-only module, because client components need the type and the
 * initial value and must not import the server-side `./operations` to get them.
 */
export type FormState = {
  ok: boolean;
  /** One line for the owner; null when there is nothing to say. */
  message: string | null;
  /** Validation messages keyed by form field name. */
  fields: Record<string, string>;
};

export const IDLE: FormState = { ok: false, message: null, fields: {} };

/** A moment in the tenant's own time zone, e.g. `6 Dec 2026, 15:30`. */
export function formatInstant(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone }).format(at);
}
