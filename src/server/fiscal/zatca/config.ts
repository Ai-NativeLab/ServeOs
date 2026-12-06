import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { zatcaEgsUnits, zatcaTenantConfig, type ZatcaEnvironment } from "./schema";
import { ZatcaConfigError } from "./errors";
import { openSecret } from "./secrets";
import type { ZatcaConfig } from "./provider";

/**
 * The only ZATCA base URL found in a primary source: the `servers` entry of the
 * developer-portal OpenAPI documents (`docs/references/zatca/api/`). It is the
 * SANDBOX.
 */
const SANDBOX_API_BASE = "https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal";

/**
 * The API base for an environment.
 *
 * Simulation and production base URLs are NOT in any primary source this work
 * could read (design spec §14 U4), so they are deployment configuration rather
 * than constants someone remembered: `ZATCA_API_BASE_SIMULATION` and
 * `ZATCA_API_BASE_PRODUCTION`. Without one, that environment cannot submit —
 * a visible, owner-actionable failure instead of a request to a guessed host.
 */
export function zatcaApiBase(environment: ZatcaEnvironment): string {
  if (environment === "sandbox") return process.env.ZATCA_API_BASE_SANDBOX || SANDBOX_API_BASE;
  const key = `ZATCA_API_BASE_${environment.toUpperCase()}`;
  const value = process.env[key];
  if (!value) {
    throw new ZatcaConfigError(
      "zatca-api-base-missing",
      `fiscal: env key ${key} is unset — the ZATCA ${environment} API address must be configured before documents can be submitted to it`,
    );
  }
  return value.replace(/\/+$/, "");
}

/** Env key naming where accepted production documents are archived. */
export const ZATCA_ARCHIVE_ENV_KEY = "ZATCA_ARCHIVE_TARGET";

/** An archive LOCATION: an object-store or HTTPS URL with a host/bucket. Any
 *  other non-empty string ("true", "todo", a bare word) does not open the gate. */
const ARCHIVE_TARGET = /^(?:s3|gs|az|https):\/\/[A-Za-z0-9][A-Za-z0-9.\-_]*(?:\/[A-Za-z0-9.\-_/]*)?$/;

/** Whether production documents may be issued and submitted right now. */
export function productionGateOpen(): boolean {
  return ARCHIVE_TARGET.test(process.env[ZATCA_ARCHIVE_ENV_KEY] ?? "");
}

/**
 * THE PRODUCTION GATE (design spec §1 Q1): nothing is issued, submitted or
 * onboarded in the production environment unless the deployment names where
 * accepted invoices are archived.
 *
 * Accepted invoices must be retained — for how long, in what format and where
 * is in ZATCA documents this work could not retrieve — and no archive store is
 * built yet. Until `ZATCA_ARCHIVE_TARGET` holds an archive location the gate is
 * closed, and it is enforced on EVERY path that could create or move a
 * production document, not only where production is selected:
 *
 *   signing      (`./zatca-finalize`)  no production invoice is signed and handed
 *                to a customer when it could not then be reported and archived;
 *   submission   (`resolveZatcaConfig`) nothing already signed is sent;
 *   onboarding   (`./zatca-onboarding`) no production certificate is requested.
 *
 * A closed gate is a WAITING state, not a failure: documents queue (unsigned,
 * so no counter is spent), the owner is alerted once a day, the till is told
 * invoicing is paused, and everything proceeds by itself when the gate opens.
 * Sandbox and simulation are never gated.
 */
export function assertArchiveConfigured(environment: ZatcaEnvironment): void {
  if (environment !== "production" || productionGateOpen()) return;
  throw new ZatcaConfigError(
    "zatca-archive-not-configured",
    `fiscal: env key ${ZATCA_ARCHIVE_ENV_KEY} is unset or is not an archive location (s3://, gs://, az:// or https://) — ` +
      "production ZATCA documents are neither issued nor submitted until an invoice archive is configured",
  );
}

/**
 * Everything `ZatcaFiscalProvider.submit` needs for one EGS unit, or `null`
 * when the tenant or the unit is not live (the worker defers; nothing is lost).
 *
 * A RETIRED UNIT STILL REPORTS WHAT IT SIGNED. Retiring stops a unit signing
 * (`./zatca-finalize` only signs with an `active` one); it does not take back
 * the documents already issued in its sequence, which are in customers' hands
 * and must still reach ZATCA within 24 hours — with the certificate that signed
 * them. So `retired` resolves here like `active`, for as long as that
 * certificate can still be used. Once it cannot, the documents are surfaced to
 * the owner under a cause of their own, never as "renew the certificate" — a
 * retired unit cannot be renewed: EXPIRED is caught here, before a call that is
 * certain to be refused; REVOKED (or otherwise refused) is known only from
 * ZATCA's answer, so `unitRetired` travels with the config and the provider
 * names the refusal accordingly.
 *
 * The CSID secret is opened lazily, inside the `credentials` thunk: a unit whose
 * secret cannot be opened fails at the call that needs it, as a
 * `ZatcaConfigError`, rather than failing every caller that merely looked it up.
 */
export async function resolveZatcaConfig(
  tenantId: string, egsUnitId: string, now: () => Date = () => new Date(),
): Promise<ZatcaConfig | null> {
  const { config, unit } = await withTenant(tenantId, async (tx) => {
    const [config] = await tx.select({
      environment: zatcaTenantConfig.environment, activationStatus: zatcaTenantConfig.activationStatus,
    }).from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
    const [unit] = await tx.select({
      status: zatcaEgsUnits.status,
      productionCertificate: zatcaEgsUnits.productionCertificate,
      productionSecretRef: zatcaEgsUnits.productionSecretRef,
      certificateNotAfter: zatcaEgsUnits.certificateNotAfter,
    }).from(zatcaEgsUnits).where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, egsUnitId))).limit(1);
    return { config, unit };
  });
  if (!config || config.activationStatus !== "active") return null;
  if (!unit || (unit.status !== "active" && unit.status !== "retired")) return null;
  if (unit.status === "retired" && unit.certificateNotAfter && unit.certificateNotAfter.getTime() <= now().getTime()) {
    throw new ZatcaConfigError(
      "zatca-retired-certificate-expired",
      `fiscal: EGS unit ${egsUnitId} is retired and its certificate expired on ${unit.certificateNotAfter.toISOString()} — ` +
        "the documents it signed can no longer be reported with it",
    );
  }
  const { productionCertificate, productionSecretRef } = unit;
  if (!productionCertificate || !productionSecretRef) {
    throw new ZatcaConfigError(
      "zatca-unit-incomplete",
      `fiscal: EGS unit ${egsUnitId} is marked active but holds no production certificate — onboard it again`,
    );
  }
  assertArchiveConfigured(config.environment);
  return {
    environment: config.environment,
    apiBase: zatcaApiBase(config.environment),
    unitRetired: unit.status === "retired",
    credentials: () => ({
      binarySecurityToken: productionCertificate,
      secret: openSecret(productionSecretRef, { tenantId, egsUnitId, column: "production_secret_ref" }),
    }),
  };
}
