import { randomUUID } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { recordAuditEvent, type AuditActorInput, type AuditContext } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import {
  zatcaEgsUnits, zatcaTenantConfig,
  type ZatcaEgsStatus, type ZatcaEgsUnit, type ZatcaEnvironment, type ZatcaTenantConfig,
} from "./schema";
import { ZatcaConfigError } from "./errors";
import { assertArchiveConfigured, zatcaApiBase } from "./config";
import { buildCsr, egsSerialNumber, generateEgsKeyPair } from "./csr";
import { openSecret, sealSecret } from "./secrets";
import { HttpZatcaTransport, type ZatcaApiResponse, type ZatcaCredentials, type ZatcaOnboardingTransport } from "./transport";
import { nextChainLink } from "./chain";
import { stampInvoice } from "./stamp";
import { readCertificate } from "./sign";
import { ksaDateTime } from "./map-order";
import { wakeWaitingZatcaSubmissions } from "./zatca-enqueue";
import { ZATCA_CURRENCY, type ZatcaInvoiceData, type ZatcaParty } from "./ubl";

/**
 * ZATCA tax registration and EGS-unit onboarding — the services behind the
 * owner's wizard (Technical Guidelines §3; design spec §7).
 *
 *   saveZatcaRegistration   seller identity, environment, delivery-VAT decision
 *   createEgsUnit           a document sequence, in `draft`
 *   requestComplianceCsid   key pair + CSR + the owner's one-time password -> compliance CSID
 *   runComplianceChecks     the documents ZATCA wants to see before trusting the unit
 *   requestProductionCsid   -> production CSID; the unit goes `active`
 *   onboardEgsUnit          the three steps above, resuming from wherever the unit is
 *   renewEgsUnit            a new key and certificate for an active unit; the chain is kept
 *   retireEgsUnit           stop signing with a unit
 *
 * ONLY ONE STEP NEEDS THE OWNER: the one-time password, generated in the
 * taxpayer's Fatoora portal session and valid for about an hour. It is passed
 * to ZATCA and discarded — never stored, logged, audited or put in an error.
 *
 * EVERY CALL TO ZATCA GOES THROUGH `ZatcaOnboardingTransport`. Tests pass a
 * fake; nothing in this repository has made one of these calls for real.
 *
 * A ZATCA refusal is a RESULT (`{ ok: false, … }`), not an exception: an expired
 * password or a failed compliance check is an ordinary thing for the wizard to
 * show and let the owner retry. Exceptions are for our own faults.
 */

const EGS_PROVIDER = "ServeOS";
/** The "model or version" part of the EGS serial. Not the app's release number:
 *  the serial is baked into the certificate and must not change with a deploy. */
const EGS_MODEL = "ServeOS-Cloud-1";
const AUDIT = {
  registration: "zatca.config.updated",
  unitCreated: "zatca.unit.created",
  complianceCsid: "zatca.unit.compliance_csid_issued",
  complianceChecked: "zatca.unit.compliance_checked",
  activated: "zatca.unit.activated",
  renewed: "zatca.unit.renewed",
  retired: "zatca.unit.retired",
  defaultChanged: "zatca.unit.default_changed",
} as const;

export class ZatcaInputError extends Error {
  constructor(readonly issues: { path: string; message: string }[]) {
    super(issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join("; "));
    this.name = "ZatcaInputError";
  }
}

const fail = (path: string, message: string): never => {
  throw new ZatcaInputError([{ path, message }]);
};

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ZatcaInputError(result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })));
}

const ARABIC = /[؀-ۿ]/;
const text = (max: number) => z.string().trim().min(1, "is required").max(max);

/** XML Implementation Standard: BR-KSA-40 (VAT number), BR-KSA-09/37/66 (address). */
const registrationSchema = z.object({
  vatNumber: z.string().trim().regex(/^3\d{13}3$/, "must be 15 digits, beginning and ending with 3"),
  sellerNameAr: text(120).refine((value) => ARABIC.test(value), "must be written in Arabic"),
  sellerNameEn: z.string().trim().max(120).optional(),
  sellerIdScheme: z.enum(["CRN", "MOM", "MLS", "700", "SAG", "OTH"]).default("CRN"),
  sellerId: z.string().trim().regex(/^[A-Za-z0-9]{1,30}$/, "must be letters and digits only"),
  address: z.object({
    street: text(127),
    additionalStreet: z.string().trim().max(127).optional(),
    buildingNumber: z.string().trim().regex(/^\d{4}$/, "must be exactly 4 digits"),
    district: text(127),
    city: text(127),
    postalCode: z.string().trim().regex(/^\d{5}$/, "must be exactly 5 digits"),
  }),
  environment: z.enum(["sandbox", "simulation", "production"]).default("sandbox"),
  deliveryFeeVat: z.enum(["standard_inclusive", "not_decided"]).default("standard_inclusive"),
});
export type ZatcaRegistrationInput = z.input<typeof registrationSchema>;

const unitSchema = z.object({
  name: text(60),
  branchId: z.string().uuid().optional(),
  location: text(127),
  industry: text(60),
});
export type CreateEgsUnitInput = z.input<typeof unitSchema>;

/** What the dashboard may know about the registration. No secrets exist on this
 *  table; the view exists so a surface never reaches for the row itself. */
export type ZatcaRegistrationView = Pick<
  ZatcaTenantConfig,
  "vatNumber" | "sellerNameAr" | "sellerNameEn" | "sellerIdScheme" | "sellerId" | "environment" | "activationStatus"
  | "deliveryFeeVat" | "defaultEgsUnitId" | "activatedAt"
> & { address: ZatcaTenantConfig["addressJson"] };

/** An EGS unit WITHOUT its key and secret references — the only shape that
 *  leaves this module. */
export type ZatcaEgsUnitView = {
  id: string;
  name: string;
  branchId: string | null;
  status: ZatcaEgsStatus;
  egsSerial: string;
  invoiceTypes: string;
  location: string | null;
  industry: string | null;
  certificateNotAfter: Date | null;
  /** Documents issued in this unit's sequence so far. */
  lastIcv: number;
  /** The unit that signs when neither the till nor the branch has its own. */
  isDefault: boolean;
  complianceReport: ComplianceCheckResult[] | null;
};

export type ComplianceCheckResult = {
  document: "simplified_invoice" | "simplified_credit_note" | "simplified_debit_note";
  icv: number;
  passed: boolean;
  httpStatus: number;
  /** ZATCA's own validation messages, as returned. */
  messages: string[];
};

export type OnboardingFailureCode =
  | "invalid-otp" | "csr-rejected" | "compliance-checks-failed" | "not-ready" | "zatca-refused" | "zatca-unreachable";

export type OnboardingResult =
  | { ok: true; unit: ZatcaEgsUnitView }
  | { ok: false; code: OnboardingFailureCode; message: string; unit: ZatcaEgsUnitView };

export type OnboardingDeps = { transport?: ZatcaOnboardingTransport; now?: () => Date };

const auditContext = (tenantId: string, audit?: AuditActorInput): AuditContext => ({
  tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint(),
});

const registrationView = (row: ZatcaTenantConfig): ZatcaRegistrationView => ({
  vatNumber: row.vatNumber, sellerNameAr: row.sellerNameAr, sellerNameEn: row.sellerNameEn,
  sellerIdScheme: row.sellerIdScheme, sellerId: row.sellerId, environment: row.environment,
  activationStatus: row.activationStatus, deliveryFeeVat: row.deliveryFeeVat, defaultEgsUnitId: row.defaultEgsUnitId,
  activatedAt: row.activatedAt, address: row.addressJson,
});

const unitView = (row: ZatcaEgsUnit, defaultUnitId: string | null = null): ZatcaEgsUnitView => ({
  isDefault: row.id === defaultUnitId,
  id: row.id, name: row.name, branchId: row.branchId, status: row.status, egsSerial: row.egsSerial,
  invoiceTypes: row.invoiceTypes, location: row.location, industry: row.industry,
  certificateNotAfter: row.certificateNotAfter, lastIcv: row.lastIcv,
  complianceReport: (row.complianceReportJson?.checks as ComplianceCheckResult[] | undefined) ?? null,
});

export async function getZatcaRegistration(tenantId: string): Promise<ZatcaRegistrationView | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1));
  return row ? registrationView(row) : null;
}

export async function listEgsUnits(tenantId: string): Promise<ZatcaEgsUnitView[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.select().from(zatcaEgsUnits).where(eq(zatcaEgsUnits.tenantId, tenantId)).orderBy(zatcaEgsUnits.createdAt);
    const [config] = await tx.select({ defaultEgsUnitId: zatcaTenantConfig.defaultEgsUnitId })
      .from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
    return rows.map((row) => unitView(row, config?.defaultEgsUnitId ?? null));
  });
}

/**
 * Creates or updates the tenant's tax registration. Does not activate anything:
 * a tenant goes live when its first unit receives a production CSID.
 *
 * @throws {ZatcaInputError} for anything a form should show beside a field.
 */
export async function saveZatcaRegistration(
  tenantId: string, input: ZatcaRegistrationInput, audit?: AuditActorInput,
): Promise<ZatcaRegistrationView> {
  const parsed = parse(registrationSchema, input);
  const [tenant] = await db.select({ country: tenants.country, currency: tenants.currency })
    .from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (tenant?.country !== "SA") fail("", "ZATCA e-invoicing applies to tenants registered in Saudi Arabia only");
  // Every amount on a ZATCA invoice is written in SAR (the builder states the
  // currency as SAR); a tenant pricing in anything else would be invoiced wrongly.
  if (tenant?.currency !== ZATCA_CURRENCY) {
    fail("", `this business is set up to price in ${tenant?.currency ?? "another currency"}; ZATCA tax invoices are issued in SAR — contact support to change the currency first`);
  }
  if (parsed.environment === "production" && productionGateRefusal("production", `tenant ${tenantId} selecting production`)) {
    fail("environment", "production cannot be selected yet — this ServeOS deployment has no invoice archive configured; contact support");
  }
  return withTenant(tenantId, async (tx) => {
    const [existing] = await tx.select().from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
    if (existing && existing.environment !== parsed.environment) {
      // A certificate belongs to the environment that issued it — a compliance
      // certificate as much as a production one. Any device that is not retired
      // and holds either would be used against the wrong ZATCA.
      const [holder] = await tx.select({ name: zatcaEgsUnits.name }).from(zatcaEgsUnits)
        .where(and(
          eq(zatcaEgsUnits.tenantId, tenantId), ne(zatcaEgsUnits.status, "retired"),
          sql`(${zatcaEgsUnits.complianceCertificate} is not null or ${zatcaEgsUnits.productionCertificate} is not null)`,
        )).limit(1);
      if (holder) fail("environment", `cannot be changed while the device “${holder.name}” holds a certificate from the ${existing.environment} environment — retire it first, then add a device in the new environment`);
    }
    const values = {
      vatNumber: parsed.vatNumber, sellerNameAr: parsed.sellerNameAr, sellerNameEn: parsed.sellerNameEn || null,
      sellerIdScheme: parsed.sellerIdScheme, sellerId: parsed.sellerId, addressJson: parsed.address,
      environment: parsed.environment, deliveryFeeVat: parsed.deliveryFeeVat,
    };
    const [row] = existing
      ? await tx.update(zatcaTenantConfig).set(values).where(eq(zatcaTenantConfig.id, existing.id)).returning()
      : await tx.insert(zatcaTenantConfig).values({ tenantId, ...values, activationStatus: "pending" }).returning();
    const changed = existing
      ? (Object.keys(values) as (keyof typeof values)[]).filter((key) => JSON.stringify(existing[key]) !== JSON.stringify(values[key]))
      : Object.keys(values);
    await recordAuditEvent(auditContext(tenantId, audit), {
      action: AUDIT.registration,
      entityType: "zatca_tenant_config",
      entityId: row.id,
      summary: existing ? "ZATCA tax registration updated" : "ZATCA tax registration created",
      metadata: { changedFields: changed, environment: row.environment, deliveryFeeVat: row.deliveryFeeVat },
    }, tx);
    // A decision that was holding documents back may just have been made.
    if (existing?.deliveryFeeVat === "not_decided" && row.deliveryFeeVat !== "not_decided") {
      await wakeWaitingZatcaSubmissions({ tenantId }, tx);
    }
    return registrationView(row);
  });
}

/** Adds a document sequence in `draft`. The first unit becomes the tenant default. */
export async function createEgsUnit(
  tenantId: string, input: CreateEgsUnitInput, audit?: AuditActorInput,
): Promise<ZatcaEgsUnitView> {
  const parsed = parse(unitSchema, input);
  return withTenant(tenantId, async (tx) => {
    const [config] = await tx.select().from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
    if (!config) fail("", "save the tax registration before adding a device");
    if (parsed.branchId) {
      const [branch] = await tx.select({ id: branches.id }).from(branches)
        .where(and(eq(branches.tenantId, tenantId), eq(branches.id, parsed.branchId))).limit(1);
      if (!branch) fail("branchId", "is not one of this tenant's branches");
    }
    const id = randomUUID();
    const [row] = await tx.insert(zatcaEgsUnits).values({
      id, tenantId, name: parsed.name, branchId: parsed.branchId ?? null, location: parsed.location, industry: parsed.industry,
      egsSerial: egsSerialNumber({ provider: EGS_PROVIDER, model: EGS_MODEL, serial: id }),
    }).returning();
    if (!config!.defaultEgsUnitId) {
      await tx.update(zatcaTenantConfig).set({ defaultEgsUnitId: id }).where(eq(zatcaTenantConfig.id, config!.id));
    }
    await recordAuditEvent(auditContext(tenantId, audit), {
      action: AUDIT.unitCreated, entityType: "zatca_egs_unit", entityId: id,
      summary: `ZATCA device "${row.name}" added`, metadata: { egsSerial: row.egsSerial, branchId: row.branchId },
    }, tx);
    return unitView(row, config!.defaultEgsUnitId ?? id);
  });
}

type Loaded = { config: ZatcaTenantConfig; unit: ZatcaEgsUnit };

async function load(tx: Tx, tenantId: string, unitId: string, lock = false): Promise<Loaded> {
  const [config] = await tx.select().from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
  if (!config) throw new ZatcaInputError([{ path: "", message: "save the tax registration before onboarding a device" }]);
  const query = tx.select().from(zatcaEgsUnits)
    .where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, unitId))).limit(1);
  const [unit] = lock ? await query.for("update") : await query;
  if (!unit) throw new ZatcaInputError([{ path: "unitId", message: "no such device" }]);
  return { config, unit };
}

const refresh = async (tenantId: string, unitId: string) => {
  const { config, unit } = await withTenant(tenantId, (tx) => load(tx, tenantId, unitId));
  return unitView(unit, config.defaultEgsUnitId);
};

/**
 * The CSR's certificate-template name for an environment (spec §7.2, §14 U5).
 *
 *   production  `ZATCA-Code-Signing`     PRIMARY SOURCE: ZATCA's "FATOORA Portal
 *   simulation  `PREZATCA-Code-Signing`  User Manual", version 3 (May 2023), p. 31
 *                                        — the note on CSR configuration for the
 *                                        FATOORA Portal and the Simulation Portal.
 *   sandbox     `TSTZATCA-Code-Signing`  VENDOR DOCUMENTATION ONLY — UNVERIFIED.
 *
 * The sandbox (developer portal) value is the weak one. No ZATCA document read
 * states it: the Developer Portal Manual (v3, Nov 2022) names no template at
 * all, and ZATCA's own sample CSR — which comes from the developer-portal API
 * document — carries `ZATCA-Code-Signing`, not `TSTZATCA-…`. Vendors disagree
 * too (one integrator reports `PREZATCA-…` accepted there). Hence the override:
 * `ZATCA_CSR_TEMPLATE_<ENVIRONMENT>` replaces the default for one environment
 * without a deploy of code. If the sandbox refuses a CSR as invalid, try
 * `ZATCA_CSR_TEMPLATE_SANDBOX=ZATCA-Code-Signing` first.
 */
const CSR_TEMPLATE: Readonly<Record<ZatcaEnvironment, string>> = {
  sandbox: "TSTZATCA-Code-Signing",
  simulation: "PREZATCA-Code-Signing",
  production: "ZATCA-Code-Signing",
};

export function csrTemplateName(environment: ZatcaEnvironment): string {
  return process.env[`ZATCA_CSR_TEMPLATE_${environment.toUpperCase()}`] || CSR_TEMPLATE[environment];
}

/**
 * Owner wording for a closed production gate, or null when it is open.
 *
 * The owner is told WHAT is wrong in terms they can pass on; the setting's name
 * — which only whoever runs the deployment can act on — goes to the server log
 * with `what` was being attempted, and nowhere the owner reads.
 */
function productionGateRefusal(environment: ZatcaEnvironment, what: string): string | null {
  try {
    assertArchiveConfigured(environment);
    return null;
  } catch (err) {
    console.warn(`[fiscal] ZATCA production gate closed (${what}): ${err instanceof Error ? err.message : String(err)}`);
    return "Production is not open on this ServeOS deployment yet — it has no invoice archive configured. Contact ServeOS support; nothing has been sent to ZATCA.";
  }
}

/** ZATCA's messages from a refusal body, whichever of its shapes it used. */
function zatcaMessages(body: unknown): string[] {
  if (typeof body === "string") return body ? [body.slice(0, 300)] : [];
  if (!body || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  const validation = record.validationResults as Record<string, unknown> | undefined;
  const lists = [record.errors, validation?.errorMessages, validation?.warningMessages];
  const messages = lists.flatMap((list) => (Array.isArray(list) ? list : [])).map((entry) => {
    const { code, message } = (entry ?? {}) as Record<string, unknown>;
    return [code, message].filter((part) => typeof part === "string").join(": ");
  }).filter(Boolean);
  if (messages.length === 0 && typeof record.message === "string") messages.push(record.message);
  return messages.slice(0, 10);
}

type IssuedCsid = { requestId: string; binarySecurityToken: string; secret: string };

/** A CSID response body. The renewal API's 428 example nests it under `value`
 *  (UNVERIFIED whether the live API does); both shapes are read. */
function issuedCsid(body: unknown): IssuedCsid | null {
  const outer = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const record = (outer.value && typeof outer.value === "object" ? outer.value : outer) as Record<string, unknown>;
  const { requestID, binarySecurityToken, secret } = record;
  if (typeof binarySecurityToken !== "string" || typeof secret !== "string" || requestID === undefined || requestID === null) return null;
  return { requestId: String(requestID), binarySecurityToken, secret };
}

const certificateOf = (binarySecurityToken: string) => Buffer.from(binarySecurityToken, "base64").toString("utf8");

async function callZatca(call: () => Promise<ZatcaApiResponse>): Promise<ZatcaApiResponse | null> {
  try {
    return await call();
  } catch {
    return null; // ZatcaTransportError: the caller reports "unreachable", nothing more
  }
}

function newKeyAndCsr(config: ZatcaTenantConfig, unit: ZatcaEgsUnit, branchName: string | null) {
  const { privateKeyPem } = generateEgsKeyPair();
  const csrPem = buildCsr({
    commonName: unit.name,
    organizationUnit: branchName ?? unit.name,
    organizationName: config.sellerNameEn || config.sellerNameAr,
    country: "SA",
    egsSerial: unit.egsSerial,
    vatNumber: config.vatNumber,
    invoiceTypes: unit.invoiceTypes,
    location: unit.location ?? config.addressJson.city,
    industry: unit.industry ?? "Retail",
    templateName: csrTemplateName(config.environment),
  }, privateKeyPem);
  return { privateKeyPem, csrPem };
}

async function branchName(tx: Tx, unit: ZatcaEgsUnit): Promise<string | null> {
  if (!unit.branchId) return null;
  const [branch] = await tx.select({ name: branches.name }).from(branches).where(eq(branches.id, unit.branchId)).limit(1);
  return branch?.name ?? null;
}

/**
 * Step 1 — the only one that needs the owner. Generates the unit's key pair and
 * CSR and exchanges them, with the one-time password, for a compliance CSID.
 *
 * A fresh key every time: an attempt that failed left nothing worth keeping.
 */
export async function requestComplianceCsid(
  tenantId: string, unitId: string, input: { otp: string }, deps: OnboardingDeps = {}, audit?: AuditActorInput,
): Promise<OnboardingResult> {
  const otp = input.otp.trim();
  if (!/^\d{4,10}$/.test(otp)) fail("otp", "enter the one-time password from the Fatoora portal (digits only)");
  const transport = deps.transport ?? new HttpZatcaTransport();
  const gate = await gateRefusal(tenantId, unitId);
  if (gate) return gate;
  const prepared = await withTenant(tenantId, async (tx) => {
    const { config, unit } = await load(tx, tenantId, unitId, true);
    if (unit.status === "active") fail("", "this device is already active — use renewal to replace its certificate");
    if (unit.status === "retired") fail("", "this device is retired");
    const material = newKeyAndCsr(config, unit, await branchName(tx, unit));
    await tx.update(zatcaEgsUnits).set({
      status: "csr_generated", csrPem: material.csrPem,
      privateKeyRef: sealSecret(material.privateKeyPem, { tenantId, egsUnitId: unit.id, column: "private_key_ref" }),
      complianceCertificate: null, complianceSecretRef: null, complianceRequestId: null, complianceReportJson: null,
      updatedAt: new Date(),
    }).where(eq(zatcaEgsUnits.id, unit.id));
    return { apiBase: zatcaApiBase(config.environment), csrPem: material.csrPem };
  });

  const response = await callZatca(() => transport.requestComplianceCsid(prepared.apiBase, {
    otp, csrBase64: Buffer.from(prepared.csrPem, "utf8").toString("base64"),
  }));
  if (!response) return failure(tenantId, unitId, "zatca-unreachable", "ZATCA could not be reached. Try again; the one-time password stays valid for about an hour.");
  const csid = response.status === 200 ? issuedCsid(response.body) : null;
  if (!csid) {
    const messages = zatcaMessages(response.body);
    const otpProblem = messages.some((message) => /otp/i.test(message));
    return failure(
      tenantId, unitId, otpProblem ? "invalid-otp" : "csr-rejected",
      otpProblem
        ? "ZATCA did not accept the one-time password. Generate a new one in the Fatoora portal and try again."
        : `ZATCA did not issue a certificate${messages.length ? `: ${messages.join("; ")}` : ` (HTTP ${response.status})`}.`,
    );
  }
  await withTenant(tenantId, async (tx) => {
    await tx.update(zatcaEgsUnits).set({
      status: "compliance_csid", complianceRequestId: csid.requestId, complianceCertificate: csid.binarySecurityToken,
      complianceSecretRef: sealSecret(csid.secret, { tenantId, egsUnitId: unitId, column: "compliance_secret_ref" }),
      updatedAt: new Date(),
    }).where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, unitId)));
    await recordAuditEvent(auditContext(tenantId, audit), {
      action: AUDIT.complianceCsid, entityType: "zatca_egs_unit", entityId: unitId,
      summary: "ZATCA compliance certificate issued", metadata: { complianceRequestId: csid.requestId },
    }, tx);
  });
  return { ok: true, unit: await refresh(tenantId, unitId) };
}

async function failure(tenantId: string, unitId: string, code: OnboardingFailureCode, message: string): Promise<OnboardingResult> {
  return { ok: false, code, message, unit: await refresh(tenantId, unitId) };
}

/**
 * Owner wording for a deployment that has no ZATCA address for this
 * environment, or null when it has one. Simulation and production addresses
 * are deployment configuration (`zatcaApiBase`); without one there is nowhere
 * to send a request. As with the production gate, the setting's name goes to
 * the server log and nowhere the owner reads.
 */
function apiAddressRefusal(environment: ZatcaEnvironment, what: string): string | null {
  try {
    zatcaApiBase(environment);
    return null;
  } catch (err) {
    if (!(err instanceof ZatcaConfigError)) throw err;
    console.warn(`[fiscal] ZATCA ${environment} is not reachable from this deployment (${what}): ${err.message}`);
    return `ZATCA's ${environment} service is not set up on this ServeOS deployment yet. Contact ServeOS support; nothing has been sent to ZATCA.`;
  }
}

/**
 * What the DEPLOYMENT must have before an onboarding step may run: an open
 * production gate (production only) and a ZATCA address for the tenant's
 * environment. A refusal result when either is missing — BEFORE any key is
 * generated or ZATCA is called, so nothing is left half-done.
 */
async function gateRefusal(tenantId: string, unitId: string): Promise<OnboardingResult | null> {
  const { config } = await withTenant(tenantId, (tx) => load(tx, tenantId, unitId));
  const what = `tenant ${tenantId} onboarding EGS unit ${unitId}`;
  const refusal = productionGateRefusal(config.environment, what) ?? apiAddressRefusal(config.environment, what);
  return refusal ? failure(tenantId, unitId, "not-ready", refusal) : null;
}

const COMPLIANCE_DOCUMENTS = [
  { document: "simplified_invoice", type: "invoice" },
  { document: "simplified_credit_note", type: "credit_note" },
  { document: "simplified_debit_note", type: "debit_note" },
] as const;

/** A fixed, synthetic 100.00 + 15% sale: the compliance checks test the UNIT's
 *  ability to produce valid documents, not any real transaction. */
function complianceDocument(
  type: ZatcaInvoiceData["documentType"], seller: ZatcaParty, link: { icv: number; previousInvoiceHash: string },
  at: Date, invoiceNumber: string, reference: string | null,
): ZatcaInvoiceData {
  const { date, time } = ksaDateTime(at);
  return {
    profile: "simplified", documentType: type, invoiceNumber, uuid: randomUUID(), issueDate: date, issueTime: time,
    icv: link.icv, previousInvoiceHash: link.previousInvoiceHash, seller,
    ...(reference ? { billingReference: reference, noteReason: "Compliance check" } : {}),
    paymentMeansCode: "10",
    vatTotal: "15.00",
    taxSubtotals: [{ taxableAmount: "100.00", taxAmount: "15.00", category: "S", percent: "15.00" }],
    totals: { lineExtension: "100.00", taxExclusive: "100.00", taxInclusive: "115.00", payable: "115.00" },
    lines: [{
      id: "1", name: "فحص الامتثال | Compliance check", quantity: "1", unitCode: "PCE", unitPrice: "100.00",
      lineNet: "100.00", vatAmount: "15.00", lineWithVat: "115.00", category: "S", percent: "15.00",
    }],
  };
}

/**
 * Step 2 — the compliance checks. For a simplified-only unit (`0100`) ZATCA
 * requires a simplified invoice, a simplified debit note and a simplified
 * credit note (Technical Guidelines §3.3.4.2). They are generated here, signed
 * with the unit's key and its COMPLIANCE certificate, and submitted.
 *
 * They are issued IN THE UNIT'S SEQUENCE: each takes the next counter and
 * chains to the previous hash, because ZATCA validates the previous-invoice
 * hash on them too. Whether that is what ZATCA expects of check documents is
 * UNVERIFIED (spec §14 U17); it is the conservative reading — a counter is never
 * reused either way.
 *
 * Needs no one-time password, so a failed check can simply be run again.
 */
export async function runComplianceChecks(
  tenantId: string, unitId: string, deps: OnboardingDeps = {}, audit?: AuditActorInput,
): Promise<OnboardingResult> {
  const transport = deps.transport ?? new HttpZatcaTransport();
  const now = deps.now ?? (() => new Date());
  const gate = await gateRefusal(tenantId, unitId);
  if (gate) return gate;
  const results: ComplianceCheckResult[] = [];
  let reference: string | null = null;
  let unreachable = false;

  for (const step of COMPLIANCE_DOCUMENTS) {
    // One short transaction per document: the counter is taken and the head
    // advanced under the unit lock, then released before the network call.
    const prepared = await withTenant(tenantId, async (tx) => {
      const { config, unit } = await load(tx, tenantId, unitId, true);
      if (unit.status !== "compliance_csid" && unit.status !== "compliance_failed") return null;
      if (!unit.privateKeyRef || !unit.complianceCertificate || !unit.complianceSecretRef) return null;
      if (unit.invoiceTypes !== "0100") {
        throw new ZatcaConfigError("zatca-standard-not-enabled", "fiscal: only simplified-invoice units (0100) can be onboarded in this version");
      }
      const link = nextChainLink({ lastIcv: unit.lastIcv, lastInvoiceHash: unit.lastInvoiceHash });
      const at = now();
      const signedAt = ksaDateTime(at);
      const number = `COMPLIANCE-${link.icv}`;
      const seller: ZatcaParty = {
        otherId: { scheme: config.sellerIdScheme, value: config.sellerId },
        address: { ...config.addressJson, countryCode: "SA" }, vatNumber: config.vatNumber, name: config.sellerNameAr,
      };
      const data = complianceDocument(step.type, seller, link, at, number, step.type === "invoice" ? null : reference);
      const stamped = stampInvoice(data, {
        privateKeyPem: openSecret(unit.privateKeyRef, { tenantId, egsUnitId: unit.id, column: "private_key_ref" }),
        certificate: certificateOf(unit.complianceCertificate),
        signingTime: `${signedAt.date}T${signedAt.time}`,
      });
      await tx.update(zatcaEgsUnits)
        .set({ lastIcv: link.icv, lastInvoiceHash: stamped.invoiceHash, updatedAt: at })
        .where(eq(zatcaEgsUnits.id, unit.id));
      const credentials: ZatcaCredentials = {
        binarySecurityToken: unit.complianceCertificate,
        secret: openSecret(unit.complianceSecretRef, { tenantId, egsUnitId: unit.id, column: "compliance_secret_ref" }),
      };
      return { apiBase: zatcaApiBase(config.environment), credentials, stamped, uuid: data.uuid, icv: link.icv, number };
    });
    if (!prepared) {
      return failure(tenantId, unitId, "not-ready", "This device has no compliance certificate yet — request one with a one-time password first.");
    }
    if (step.type === "invoice") reference = prepared.number;
    const response = await callZatca(() => transport.checkComplianceInvoice(prepared.apiBase, prepared.credentials, {
      invoiceHash: prepared.stamped.invoiceHash, uuid: prepared.uuid,
      invoice: Buffer.from(prepared.stamped.xml, "utf8").toString("base64"),
    }));
    if (!response) {
      unreachable = true;
      break;
    }
    results.push({
      document: step.document, icv: prepared.icv, httpStatus: response.status,
      passed: response.status === 200 || response.status === 202, messages: zatcaMessages(response.body),
    });
  }

  const passed = !unreachable && results.length === COMPLIANCE_DOCUMENTS.length && results.every((result) => result.passed);
  await withTenant(tenantId, async (tx) => {
    await tx.update(zatcaEgsUnits).set({
      status: passed ? "compliance_passed" : "compliance_failed",
      complianceReportJson: { checks: results, checkedAt: now().toISOString() }, updatedAt: new Date(),
    }).where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, unitId)));
    await recordAuditEvent(auditContext(tenantId, audit), {
      action: AUDIT.complianceChecked, entityType: "zatca_egs_unit", entityId: unitId,
      summary: passed ? "ZATCA compliance checks passed" : "ZATCA compliance checks did not pass",
      metadata: { passed, documents: results.map((result) => ({ document: result.document, icv: result.icv, passed: result.passed })) },
    }, tx);
  });
  if (unreachable) return failure(tenantId, unitId, "zatca-unreachable", "ZATCA could not be reached while running the compliance checks. Run them again.");
  if (!passed) {
    const first = results.find((result) => !result.passed);
    return failure(
      tenantId, unitId, "compliance-checks-failed",
      `ZATCA did not accept the ${first?.document.replace(/_/g, " ")}${first?.messages.length ? `: ${first.messages.join("; ")}` : ""}.`,
    );
  }
  return { ok: true, unit: await refresh(tenantId, unitId) };
}

/**
 * Step 3 — exchanges the compliance CSID for a production CSID. The unit
 * becomes `active`; if it is the tenant's first, the tenant goes live and
 * anything that was waiting for a device is woken.
 */
export async function requestProductionCsid(
  tenantId: string, unitId: string, deps: OnboardingDeps = {}, audit?: AuditActorInput,
): Promise<OnboardingResult> {
  const transport = deps.transport ?? new HttpZatcaTransport();
  const now = deps.now ?? (() => new Date());
  const gate = await gateRefusal(tenantId, unitId);
  if (gate) return gate;
  const prepared = await withTenant(tenantId, async (tx) => {
    const { config, unit } = await load(tx, tenantId, unitId);
    if (unit.status !== "compliance_passed" || !unit.complianceCertificate || !unit.complianceSecretRef || !unit.complianceRequestId) {
      return null;
    }
    return {
      apiBase: zatcaApiBase(config.environment), complianceRequestId: unit.complianceRequestId,
      credentials: {
        binarySecurityToken: unit.complianceCertificate,
        secret: openSecret(unit.complianceSecretRef, { tenantId, egsUnitId: unit.id, column: "compliance_secret_ref" }),
      },
    };
  });
  if (!prepared) return failure(tenantId, unitId, "not-ready", "The compliance checks must pass before a production certificate can be requested.");
  const response = await callZatca(() => transport.requestProductionCsid(
    prepared.apiBase, prepared.credentials, { complianceRequestId: prepared.complianceRequestId },
  ));
  if (!response) return failure(tenantId, unitId, "zatca-unreachable", "ZATCA could not be reached. Try again.");
  const csid = response.status === 200 ? issuedCsid(response.body) : null;
  if (!csid) {
    const messages = zatcaMessages(response.body);
    return failure(tenantId, unitId, "zatca-refused", `ZATCA did not issue a production certificate${messages.length ? `: ${messages.join("; ")}` : ` (HTTP ${response.status})`}.`);
  }
  await withTenant(tenantId, (tx) => activate(tx, tenantId, unitId, csid, now(), AUDIT.activated, audit));
  return { ok: true, unit: await refresh(tenantId, unitId) };
}

/** Installs a production CSID and makes the unit (and, if needed, the tenant) live. */
async function activate(
  tx: Tx, tenantId: string, unitId: string, csid: IssuedCsid, at: Date, action: string, audit?: AuditActorInput,
  extra: Partial<typeof zatcaEgsUnits.$inferInsert> = {},
): Promise<void> {
  const notAfter = readCertificate(certificateOf(csid.binarySecurityToken)).notAfter;
  await tx.update(zatcaEgsUnits).set({
    ...extra,
    status: "active", productionCertificate: csid.binarySecurityToken,
    productionSecretRef: sealSecret(csid.secret, { tenantId, egsUnitId: unitId, column: "production_secret_ref" }),
    certificateNotAfter: notAfter, updatedAt: at,
  }).where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, unitId)));
  const [config] = await tx.select().from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
  if (config) {
    // THE DEFAULT MUST BE A UNIT THAT CAN SIGN. It was set when the first device
    // was merely added; if that device never activated (failed checks,
    // abandoned) or has been retired, every sale would wait on it forever. So a
    // unit that activates while the default cannot sign BECOMES the default.
    const [currentDefault] = config.defaultEgsUnitId
      ? await tx.select({ status: zatcaEgsUnits.status }).from(zatcaEgsUnits).where(eq(zatcaEgsUnits.id, config.defaultEgsUnitId)).limit(1)
      : [];
    const defaultCanSign = config.defaultEgsUnitId === unitId || currentDefault?.status === "active";
    const changes = {
      ...(config.activationStatus !== "active" ? { activationStatus: "active" as const, activatedAt: at } : {}),
      ...(defaultCanSign ? {} : { defaultEgsUnitId: unitId }),
    };
    if (Object.keys(changes).length > 0) {
      await tx.update(zatcaTenantConfig).set(changes).where(eq(zatcaTenantConfig.id, config.id));
    }
  }
  await recordAuditEvent(auditContext(tenantId, audit), {
    action, entityType: "zatca_egs_unit", entityId: unitId,
    summary: action === AUDIT.renewed ? "ZATCA device certificate renewed" : "ZATCA device activated with a production certificate",
    metadata: { certificateNotAfter: notAfter.toISOString(), tenantActivated: config?.activationStatus !== "active" },
  }, tx);
  // Documents that were waiting for a working device can go now.
  await wakeWaitingZatcaSubmissions({ tenantId }, tx);
}

/**
 * The whole onboarding, resuming from wherever the unit is. The one-time
 * password is needed only if the unit has no compliance CSID yet.
 */
export async function onboardEgsUnit(
  tenantId: string, unitId: string, input: { otp?: string }, deps: OnboardingDeps = {}, audit?: AuditActorInput,
): Promise<OnboardingResult> {
  let unit = await refresh(tenantId, unitId);
  if (unit.status === "draft" || unit.status === "csr_generated") {
    if (!input.otp) return { ok: false, code: "invalid-otp", message: "Enter the one-time password from the Fatoora portal.", unit };
    const step = await requestComplianceCsid(tenantId, unitId, { otp: input.otp }, deps, audit);
    if (!step.ok) return step;
    unit = step.unit;
  }
  if (unit.status === "compliance_csid" || unit.status === "compliance_failed") {
    const step = await runComplianceChecks(tenantId, unitId, deps, audit);
    if (!step.ok) return step;
    unit = step.unit;
  }
  if (unit.status === "compliance_passed") return requestProductionCsid(tenantId, unitId, deps, audit);
  return unit.status === "active"
    ? { ok: true, unit }
    : { ok: false, code: "not-ready", message: `This device is ${unit.status} and cannot be onboarded.`, unit };
}

/**
 * Renews an active unit's certificate: a NEW key pair and CSR, authenticated
 * with the current production CSID plus a fresh one-time password.
 *
 * THE CHAIN IS KEPT. The unit's counter and previous hash carry on; only the
 * key and certificate change.
 *
 * The new key replaces the old one only when ZATCA has issued the certificate
 * for it, in one write. If ZATCA answers `428 NOT_COMPLIANT` it has issued a
 * COMPLIANCE certificate instead: the unit goes back through the checks (with
 * the new key) and then to a production CSID, without another password.
 */
export async function renewEgsUnit(
  tenantId: string, unitId: string, input: { otp: string }, deps: OnboardingDeps = {}, audit?: AuditActorInput,
): Promise<OnboardingResult> {
  const otp = input.otp.trim();
  if (!/^\d{4,10}$/.test(otp)) fail("otp", "enter the one-time password from the Fatoora portal (digits only)");
  const transport = deps.transport ?? new HttpZatcaTransport();
  const now = deps.now ?? (() => new Date());
  const gate = await gateRefusal(tenantId, unitId);
  if (gate) return gate;
  const prepared = await withTenant(tenantId, async (tx) => {
    const { config, unit } = await load(tx, tenantId, unitId);
    if ((unit.status !== "active" && unit.status !== "suspended") || !unit.productionCertificate || !unit.productionSecretRef) return null;
    const material = newKeyAndCsr(config, unit, await branchName(tx, unit));
    return {
      apiBase: zatcaApiBase(config.environment), ...material,
      credentials: {
        binarySecurityToken: unit.productionCertificate,
        secret: openSecret(unit.productionSecretRef, { tenantId, egsUnitId: unit.id, column: "production_secret_ref" }),
      },
    };
  });
  if (!prepared) return failure(tenantId, unitId, "not-ready", "Only a device that has been onboarded can be renewed.");
  const response = await callZatca(() => transport.renewProductionCsid(prepared.apiBase, prepared.credentials, {
    otp, csrBase64: Buffer.from(prepared.csrPem, "utf8").toString("base64"),
  }));
  if (!response) return failure(tenantId, unitId, "zatca-unreachable", "ZATCA could not be reached. Try again; the one-time password stays valid for about an hour.");
  const csid = response.status === 200 || response.status === 428 ? issuedCsid(response.body) : null;
  if (!csid) {
    const messages = zatcaMessages(response.body);
    const otpProblem = messages.some((message) => /otp/i.test(message));
    return failure(
      tenantId, unitId, otpProblem ? "invalid-otp" : "zatca-refused",
      otpProblem
        ? "ZATCA did not accept the one-time password. Generate a new one in the Fatoora portal and try again."
        : `ZATCA did not renew the certificate${messages.length ? `: ${messages.join("; ")}` : ` (HTTP ${response.status})`}.`,
    );
  }
  const newKey = {
    csrPem: prepared.csrPem,
    privateKeyRef: sealSecret(prepared.privateKeyPem, { tenantId, egsUnitId: unitId, column: "private_key_ref" }),
  };
  if (response.status === 200) {
    await withTenant(tenantId, (tx) => activate(tx, tenantId, unitId, csid, now(), AUDIT.renewed, audit, newKey));
    return { ok: true, unit: await refresh(tenantId, unitId) };
  }
  // 428: a compliance certificate for the new key. Checks, then production.
  await withTenant(tenantId, async (tx) => {
    await tx.update(zatcaEgsUnits).set({
      ...newKey, status: "compliance_csid", complianceRequestId: csid.requestId, complianceCertificate: csid.binarySecurityToken,
      complianceSecretRef: sealSecret(csid.secret, { tenantId, egsUnitId: unitId, column: "compliance_secret_ref" }),
      complianceReportJson: null, updatedAt: new Date(),
    }).where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, unitId)));
    await recordAuditEvent(auditContext(tenantId, audit), {
      action: AUDIT.complianceCsid, entityType: "zatca_egs_unit", entityId: unitId,
      summary: "ZATCA asked for the compliance checks again on renewal", metadata: { complianceRequestId: csid.requestId, renewal: true },
    }, tx);
  });
  return onboardEgsUnit(tenantId, unitId, {}, deps, audit);
}

/**
 * Stops a unit signing. Three things follow, and each matters:
 *
 *   - WHAT IT ALREADY SIGNED IS STILL REPORTED. Its documents are in customers'
 *     hands; `resolveZatcaConfig` keeps submitting them with the retired unit's
 *     certificate. So the certificate must NOT be revoked in the Fatoora portal
 *     until those are through — the dashboard says so.
 *   - THE DEFAULT MOVES. If this was the tenant's default unit, the default is
 *     handed to another active unit, or cleared when there is none (the next
 *     unit to activate takes it).
 *   - A unit that never worked (draft, failed compliance checks) can always be
 *     retired: that is the way out of a dead end. The only refusal is retiring
 *     the LAST ACTIVE unit of a live tenant, which would stop invoices being
 *     issued — onboard its replacement first.
 *
 * Revocation itself is the taxpayer's act in the portal (Technical Guidelines
 * §3.3.7); there is no API for it.
 */
export async function retireEgsUnit(tenantId: string, unitId: string, audit?: AuditActorInput): Promise<ZatcaEgsUnitView> {
  return withTenant(tenantId, async (tx) => {
    const { config, unit } = await load(tx, tenantId, unitId, true);
    if (unit.status === "retired") return unitView(unit, config.defaultEgsUnitId);
    const [successor] = await tx.select({ id: zatcaEgsUnits.id }).from(zatcaEgsUnits)
      .where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.status, "active"), ne(zatcaEgsUnits.id, unit.id)))
      .orderBy(zatcaEgsUnits.createdAt).limit(1);
    if (unit.status === "active" && config.activationStatus === "active" && !successor) {
      fail("", "this is the only active device — onboard a replacement before retiring it, or invoices will stop being issued");
    }
    const [row] = await tx.update(zatcaEgsUnits).set({ status: "retired", updatedAt: new Date() })
      .where(eq(zatcaEgsUnits.id, unit.id)).returning();
    const wasDefault = config.defaultEgsUnitId === unit.id;
    const defaultUnitId = wasDefault ? successor?.id ?? null : config.defaultEgsUnitId;
    if (wasDefault) {
      await tx.update(zatcaTenantConfig).set({ defaultEgsUnitId: defaultUnitId }).where(eq(zatcaTenantConfig.id, config.id));
    }
    await recordAuditEvent(auditContext(tenantId, audit), {
      action: AUDIT.retired, entityType: "zatca_egs_unit", entityId: unit.id,
      summary: `ZATCA device "${unit.name}" retired`,
      metadata: { lastIcv: unit.lastIcv, previousStatus: unit.status, wasDefault, newDefaultUnitId: wasDefault ? defaultUnitId : undefined },
    }, tx);
    return unitView(row, defaultUnitId);
  });
}

/**
 * The owner's choice of which ACTIVE unit signs when neither the till nor the
 * branch has its own — every web and WhatsApp order, and every till without a
 * unit of its own.
 */
export async function setDefaultEgsUnit(tenantId: string, unitId: string, audit?: AuditActorInput): Promise<ZatcaEgsUnitView> {
  return withTenant(tenantId, async (tx) => {
    const { config, unit } = await load(tx, tenantId, unitId, true);
    if (unit.status !== "active") fail("", "only an active device can be the default — connect it to ZATCA first");
    if (config.defaultEgsUnitId !== unit.id) {
      await tx.update(zatcaTenantConfig).set({ defaultEgsUnitId: unit.id }).where(eq(zatcaTenantConfig.id, config.id));
      await recordAuditEvent(auditContext(tenantId, audit), {
        action: AUDIT.defaultChanged, entityType: "zatca_egs_unit", entityId: unit.id,
        summary: `ZATCA default device changed to "${unit.name}"`,
        metadata: { previousDefaultUnitId: config.defaultEgsUnitId },
      }, tx);
      await wakeWaitingZatcaSubmissions({ tenantId }, tx);
    }
    return unitView(unit, unit.id);
  });
}
