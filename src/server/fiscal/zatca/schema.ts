import {
  pgTable, uuid, text, timestamp, integer, bigint, boolean, jsonb, date, pgEnum, uniqueIndex, index, check,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { orders } from "@/server/ordering/schema";
import { posDevices } from "@/server/pos/schema";
import { refunds } from "@/server/pos/refund-schema";

/**
 * Saudi ZATCA ("Fatoora" Phase 2) e-invoicing tables — design spec
 * `docs/moai/specs/2026-12-06-zatca-fiscal-provider-design.md` §9.2.
 *
 * SEPARATE FROM `eta_*` ON PURPOSE (spec §9.3). ETA's tables are shaped by
 * ETA's model and its worker's idempotency rests on their indexes; ZATCA needs
 * columns ETA has no use for (counter, previous hash, signed XML, EGS unit).
 * The two regimes share the `FiscalProvider` interface, not storage.
 */

export const zatcaEnvironmentEnum = pgEnum("zatca_environment", ["sandbox", "simulation", "production"]);
export const zatcaActivationStatusEnum = pgEnum("zatca_activation_status", ["not_configured", "pending", "active", "suspended"]);
/** The EGS unit's certificate lifecycle (spec §7.3). Only `active` signs. */
export const zatcaEgsStatusEnum = pgEnum("zatca_egs_status", [
  "draft", "csr_generated", "compliance_csid", "compliance_failed", "compliance_passed", "active", "suspended", "retired",
]);
/** Where the unit's private key lives — `device` is the offline-issuance stage (spec §8). */
export const zatcaSigningLocationEnum = pgEnum("zatca_signing_location", ["server", "device"]);
/**
 * `simplified_*` are B2C and REPORTED within 24 hours; `standard_*` are B2B and
 * CLEARED before issue. Debit notes exist in the library (the compliance checks
 * need one) but have no ServeOS trigger, so they are not a storable kind.
 */
export const zatcaDocumentKindEnum = pgEnum("zatca_document_kind", [
  "simplified_invoice", "simplified_credit_note", "standard_invoice", "standard_credit_note",
]);
/**
 *   pending   queued; signed or not yet signed; not yet accepted by ZATCA
 *   reported  simplified document accepted (HTTP 200/202/409)
 *   cleared   standard document accepted and stamped by ZATCA (HTTP 200/202/208)
 *   rejected  ZATCA refused it (HTTP 400). Terminal; a correction is a NEW row.
 *   failed    cannot proceed without a human (bad data, broken setup)
 *
 * A transport failure is NOT a status: the row stays `pending` with a later
 * `next_attempt_at`, because a signed document must eventually reach ZATCA.
 */
/**
 * How a Saudi tenant's delivery fee is treated for VAT. ServeOS charges the fee
 * outside its own VAT base, so the invoice has to say what it is:
 *   standard_inclusive  a standard-rated line whose VAT is INSIDE the fee — the
 *                       customer-facing total is unchanged. The default; owner
 *                       and tax adviser to confirm (design spec §1, D11).
 *   not_decided         orders carrying a delivery fee wait, unissued, until the
 *                       owner chooses.
 */
export const zatcaDeliveryFeeVatEnum = pgEnum("zatca_delivery_fee_vat", ["standard_inclusive", "not_decided"]);
export const zatcaSubmissionStatusEnum = pgEnum("zatca_submission_status", ["pending", "reported", "cleared", "rejected", "failed"]);

/** The seller's registered national address — every part is mandatory on every
 *  invoice, simplified included (XML Implementation Standard BR-KSA-09). */
export type ZatcaSellerAddress = {
  street: string;
  additionalStreet?: string;
  /** Exactly 4 digits (BR-KSA-37). */
  buildingNumber: string;
  district: string;
  city: string;
  /** Exactly 5 digits (BR-KSA-66). */
  postalCode: string;
};

/** The B2B buyer captured for a standard invoice (deferred stage). */
export type ZatcaBuyer = {
  name: string;
  vatNumber?: string;
  otherId?: { scheme: string; value: string };
  address: ZatcaSellerAddress & { countryCode: string };
};

/**
 * One row per document sequence — ZATCA's "EGS unit". It owns a key pair, a
 * certificate (CSID), and the counter + previous-hash chain every document it
 * issues is linked into.
 *
 * NOT NECESSARILY A TILL. Under the centralised deployment ZATCA describes
 * (Technical Guidelines §3.5.1) the unit is server-side; a tenant starts with
 * one. `branch_id` / `pos_device_id` scope a unit to a branch or a till when a
 * tenant needs more than one sequence — resolution is device, then branch, then
 * the tenant default (`zatca_tenant_config.default_egs_unit_id`).
 *
 * THE MOST SENSITIVE TABLE IN THE PRODUCT. `private_key_ref` and the two
 * `*_secret_ref` columns hold REFERENCES, never plaintext: either an encrypted
 * envelope bound to this tenant, unit and column, or an `env://` name in the
 * tenant's namespace (see `./secrets`). No read model may select them.
 */
export const zatcaEgsUnits = pgTable("zatca_egs_units", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** The CSR's Common Name — the owner's name or asset tag for the unit. */
  name: text("name").notNull(),
  branchId: uuid("branch_id").references(() => branches.id, { onDelete: "restrict" }),
  /** RESTRICT: deleting the till out from under its sequence would orphan a
   *  chain that documents already in customers' hands belong to. */
  posDeviceId: uuid("pos_device_id").references(() => posDevices.id, { onDelete: "restrict" }),
  /** `1-<provider>|2-<model>|3-<serial>` (Security Features §2.2.2 Table 1). */
  egsSerial: text("egs_serial").notNull(),
  /** The CSR's functionality map, "TSCZ": `0100` = simplified only, `1100` = both. */
  invoiceTypes: text("invoice_types").notNull().default("0100"),
  signingLocation: zatcaSigningLocationEnum("signing_location").notNull().default("server"),
  status: zatcaEgsStatusEnum("status").notNull().default("draft"),
  csrPem: text("csr_pem"),
  privateKeyRef: text("private_key_ref"),
  /** `requestID` of the compliance CSID — the production CSID request sends it back. */
  complianceRequestId: text("compliance_request_id"),
  /** `binarySecurityToken` values are certificates: public, stored as returned. */
  complianceCertificate: text("compliance_certificate"),
  complianceSecretRef: text("compliance_secret_ref"),
  productionCertificate: text("production_certificate"),
  productionSecretRef: text("production_secret_ref"),
  certificateNotAfter: timestamp("certificate_not_after", { withTimezone: true }),
  /** CSR `registeredAddress` — where the unit is, e.g. the branch's short national address. */
  location: text("location"),
  /** CSR `businessCategory` — the industry the unit invoices for. */
  industry: text("industry"),
  /** What ZATCA answered to each compliance-check document, for the owner to
   *  read when a check fails. Never credentials. */
  complianceReportJson: jsonb("compliance_report_json").$type<Record<string, unknown>>(),
  /**
   * The chain head: counter and base64 hash of the last document GENERATED in
   * this sequence. Advanced under a row lock in the same transaction that
   * stores the signed document (`./finalize`), so a counter is never reused and
   * never skipped. A rejected document does NOT roll it back — its counter and
   * hash stay in the chain (Technical Guidelines §7).
   *
   * `bigint` read as a JS number: 2^53 documents is not a reachable count, and
   * a number keeps the pure chain code free of BigInt.
   */
  lastIcv: bigint("last_icv", { mode: "number" }).notNull().default(0),
  /** Null until the first document: its previous hash is the genesis constant. */
  lastInvoiceHash: text("last_invoice_hash"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("zatca_egs_units_tenant").on(t.tenantId),
  // At most one sequence per till, and one branch-wide sequence per branch.
  uniqueIndex("zatca_egs_units_device").on(t.tenantId, t.posDeviceId).where(sql`${t.posDeviceId} is not null`),
  uniqueIndex("zatca_egs_units_branch").on(t.tenantId, t.branchId)
    .where(sql`${t.branchId} is not null and ${t.posDeviceId} is null`),
  // A sequence has a previous hash exactly when it has issued a document.
  check("zatca_egs_units_chain_head", sql`(last_icv = 0) = (last_invoice_hash is null) and last_icv >= 0`),
]);

/**
 * One row per Saudi tenant — the taxpayer's identity as it must appear on every
 * invoice. Held on the tenant, not on `branches`: one VAT registration and one
 * registered address per tenant (spec §1 Q5, §11 R2).
 */
export const zatcaTenantConfig = pgTable("zatca_tenant_config", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** 15 digits, first and last digit 3 (BR-KSA-40). */
  vatNumber: text("vat_number").notNull(),
  /** Arabic legal name — printed, in the XML, and QR tag 1. */
  sellerNameAr: text("seller_name_ar").notNull(),
  sellerNameEn: text("seller_name_en"),
  /** "Other seller ID" (BT-29) scheme, e.g. `CRN` commercial registration (BR-KSA-08). */
  sellerIdScheme: text("seller_id_scheme").notNull().default("CRN"),
  sellerId: text("seller_id").notNull(),
  addressJson: jsonb("address_json").$type<ZatcaSellerAddress>().notNull(),
  environment: zatcaEnvironmentEnum("environment").notNull().default("sandbox"),
  /** Gate for the whole regime: nothing is enqueued for a tenant that is not `active`. */
  activationStatus: zatcaActivationStatusEnum("activation_status").notNull().default("not_configured"),
  /** The sequence used when neither the till nor the branch has its own —
   *  including every web and WhatsApp order. RESTRICT: nominate a replacement first. */
  defaultEgsUnitId: uuid("default_egs_unit_id").references(() => zatcaEgsUnits.id, { onDelete: "restrict" }),
  deliveryFeeVat: zatcaDeliveryFeeVatEnum("delivery_fee_vat").notNull().default("standard_inclusive"),
  /**
   * When `activation_status` last became `active`. The reconciliation sweep
   * issues invoices only for sales placed AFTER this moment — a sale rung
   * before the tenant was onboarded is not retroactively invoiced. Null means
   * "never activated": nothing is swept.
   */
  activatedAt: timestamp("activated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("zatca_tenant_config_tenant").on(t.tenantId),
]);

/**
 * One row per ZATCA document. Queue semantics mirror `eta_submissions`
 * (status + attempts + next_attempt_at lease/backoff) with two differences that
 * come from ZATCA's rules, not from taste:
 *
 *   - A row is SIGNED exactly once, when `uuid`/`icv`/`invoice_hash`/`signed_xml`
 *     are stamped together. After that those columns never change: the same
 *     bytes are retried on a transport failure, and a rejection is answered
 *     with a NEW row (`supersedes_id`) carrying a new UUID, counter and hash.
 *   - `signed_xml` is `text`: it is the exact byte sequence that was hashed and
 *     signed, and what is sent base64-encoded. It must never be re-serialized.
 */
export const zatcaSubmissions = pgTable("zatca_submissions", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  kind: zatcaDocumentKindEnum("kind").notNull(),
  /** RESTRICT, not cascade: an issued tax document must outlive attempts to
   *  delete its sale or refund. Exactly one is set — `zatca_submissions_parent_xor`. */
  orderId: uuid("order_id").references(() => orders.id, { onDelete: "restrict" }),
  refundId: uuid("refund_id").references(() => refunds.id, { onDelete: "restrict" }),
  status: zatcaSubmissionStatusEnum("status").notNull().default("pending"),
  /** ZATCA accepted the document but reported warnings (HTTP 202). */
  hasWarnings: boolean("has_warnings").notNull().default(false),
  /** Null until the row is signed. */
  egsUnitId: uuid("egs_unit_id").references(() => zatcaEgsUnits.id, { onDelete: "restrict" }),
  /** `cbc:ID` (BT-1). */
  invoiceNumber: text("invoice_number"),
  /** `cbc:UUID` (KSA-1). */
  uuid: text("uuid"),
  /** Invoice counter value (KSA-16) within `egs_unit_id`'s sequence. */
  icv: bigint("icv", { mode: "number" }),
  previousInvoiceHash: text("previous_invoice_hash"),
  invoiceHash: text("invoice_hash"),
  signedXml: text("signed_xml"),
  /** base64 TLV for the printed QR. For a cleared standard invoice this is
   *  replaced by the QR in the XML ZATCA returns. */
  qrPayload: text("qr_payload"),
  /** The ZATCA-stamped XML a clearance returns — the legal document for a
   *  standard invoice. Null for simplified documents. */
  clearedXml: text("cleared_xml"),
  /** The REJECTED row this one corrects. Not set on an original. RESTRICT: the
   *  rejected document is part of the sequence and of this row's history. */
  supersedesId: uuid("supersedes_id").references((): AnyPgColumn => zatcaSubmissions.id, { onDelete: "restrict" }),
  buyerJson: jsonb("buyer_json").$type<ZatcaBuyer>(),
  /** ZATCA's response body. Never credentials or headers. */
  responseJson: jsonb("response_json").$type<Record<string, unknown>>(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lastError: text("last_error"),
  /**
   * The machine-readable cause of the row's current trouble, or null when it has
   * none. On a `pending` row it means WAITING: on the tenant's setup (a
   * suspended unit, refused credentials, an undecided setting), on ZATCA being
   * reachable, or on the invoice a credit note references. Such a row is
   * re-examined on a schedule and moves on by itself once the cause is gone. On
   * a `failed` row it is why a person is needed. It keys the owner's
   * one-alert-per-cause-per-day and the dashboard's grouping.
   */
  problemCode: text("problem_code"),
  /** How many times the row was postponed because something it depends on was
   *  not ready. Capped: a row cannot wait forever (see `./zatca-worker`). */
  deferrals: integer("deferrals").notNull().default(0),
  /** When the document was ISSUED — signed and placed in its sequence. This
   *  instant is the invoice's issue date/time and starts the 24-hour reporting
   *  window; it is not the order's `placed_at`. */
  issuedAt: timestamp("issued_at", { withTimezone: true }),
  submittedAt: timestamp("submitted_at", { withTimezone: true }),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  /** Set once, when the owner was told this document is close to or past the
   *  24-hour reporting window. A side-effect record, not a status. */
  lateNotifiedAt: timestamp("late_notified_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("zatca_submissions_claim").on(t.status, t.nextAttemptAt),
  // ORIGINAL-document uniqueness: one row with no supersedes_id per sale / refund, forever.
  uniqueIndex("zatca_submissions_order_original").on(t.tenantId, t.kind, t.orderId)
    .where(sql`${t.orderId} is not null and ${t.supersedesId} is null`),
  uniqueIndex("zatca_submissions_refund_original").on(t.tenantId, t.kind, t.refundId)
    .where(sql`${t.refundId} is not null and ${t.supersedesId} is null`),
  // LIVE-document uniqueness: at most one non-rejected row per sale / refund, so a
  // rejected document can be superseded exactly once at a time.
  uniqueIndex("zatca_submissions_order_live").on(t.tenantId, t.kind, t.orderId)
    .where(sql`${t.orderId} is not null and ${t.status} <> 'rejected'`),
  uniqueIndex("zatca_submissions_refund_live").on(t.tenantId, t.kind, t.refundId)
    .where(sql`${t.refundId} is not null and ${t.status} <> 'rejected'`),
  index("zatca_submissions_order_lookup").on(t.tenantId, t.orderId),
  index("zatca_submissions_refund_lookup").on(t.tenantId, t.refundId),
  index("zatca_submissions_tenant_created").on(t.tenantId, t.createdAt),
  uniqueIndex("zatca_submissions_uuid").on(t.tenantId, t.uuid).where(sql`${t.uuid} is not null`),
  // The counter is never reused within a sequence — enforced, not assumed.
  uniqueIndex("zatca_submissions_unit_icv").on(t.egsUnitId, t.icv).where(sql`${t.icv} is not null`),
  check(
    "zatca_submissions_parent_xor",
    sql`(kind in ('simplified_invoice','standard_invoice') and order_id is not null and refund_id is null) or (kind in ('simplified_credit_note','standard_credit_note') and refund_id is not null and order_id is null)`,
  ),
  // Signed all at once or not at all.
  check(
    "zatca_submissions_signed_together",
    sql`(uuid is null and icv is null and invoice_hash is null and signed_xml is null and egs_unit_id is null) or (uuid is not null and icv is not null and invoice_hash is not null and signed_xml is not null and egs_unit_id is not null and previous_invoice_hash is not null and invoice_number is not null)`,
  ),
]);

export type ZatcaEgsUnit = typeof zatcaEgsUnits.$inferSelect;
export type ZatcaTenantConfig = typeof zatcaTenantConfig.$inferSelect;
export type ZatcaSubmission = typeof zatcaSubmissions.$inferSelect;
export type ZatcaEnvironment = (typeof zatcaEnvironmentEnum.enumValues)[number];
export type ZatcaDocumentKind = (typeof zatcaDocumentKindEnum.enumValues)[number];
export type ZatcaSubmissionStatus = (typeof zatcaSubmissionStatusEnum.enumValues)[number];
export type ZatcaEgsStatus = (typeof zatcaEgsStatusEnum.enumValues)[number];

/**
 * One row per (tenant, cause, day) — the ledger that makes owner alerts
 * "one per cause per day, not one per order". Inserting the row IS the right to
 * notify: `ON CONFLICT DO NOTHING` decides the race between two drains.
 */
export const zatcaOwnerAlerts = pgTable("zatca_owner_alerts", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** A `problem_code`, or a worker cause such as `zatca-rejected` / `zatca-late`. */
  cause: text("cause").notNull(),
  /** The Saudi calendar day the alert belongs to. */
  day: date("day").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("zatca_owner_alerts_cause_day").on(t.tenantId, t.cause, t.day),
]);

export type ZatcaDeliveryFeeVatSetting = (typeof zatcaDeliveryFeeVatEnum.enumValues)[number];

/**
 * `next_attempt_at` for "due now, ahead of everything else". The epoch rather
 * than `now()`: the worker decides what is due by comparing against ITS clock
 * (millisecond precision, injectable), so a database `now()` — microseconds,
 * and a different clock — can land a hair in the worker's future and make a row
 * that was just re-queued invisible to the very next pass.
 */
export const ZATCA_DUE_IMMEDIATELY = new Date(0);
