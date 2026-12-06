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

/**
 * Everything `ZatcaFiscalProvider.submit` needs for one EGS unit, or `null`
 * when the tenant or the unit is not live (the worker defers; nothing is lost).
 *
 * The CSID secret is opened lazily, inside the `credentials` thunk: a unit whose
 * secret cannot be opened fails at the call that needs it, as a
 * `ZatcaConfigError`, rather than failing every caller that merely looked it up.
 */
export async function resolveZatcaConfig(tenantId: string, egsUnitId: string): Promise<ZatcaConfig | null> {
  const { config, unit } = await withTenant(tenantId, async (tx) => {
    const [config] = await tx.select({
      environment: zatcaTenantConfig.environment, activationStatus: zatcaTenantConfig.activationStatus,
    }).from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1);
    const [unit] = await tx.select({
      status: zatcaEgsUnits.status,
      productionCertificate: zatcaEgsUnits.productionCertificate,
      productionSecretRef: zatcaEgsUnits.productionSecretRef,
    }).from(zatcaEgsUnits).where(and(eq(zatcaEgsUnits.tenantId, tenantId), eq(zatcaEgsUnits.id, egsUnitId))).limit(1);
    return { config, unit };
  });
  if (!config || config.activationStatus !== "active") return null;
  if (!unit || unit.status !== "active") return null;
  const { productionCertificate, productionSecretRef } = unit;
  if (!productionCertificate || !productionSecretRef) {
    throw new ZatcaConfigError(
      "zatca-unit-incomplete",
      `fiscal: EGS unit ${egsUnitId} is marked active but holds no production certificate — onboard it again`,
    );
  }
  return {
    environment: config.environment,
    apiBase: zatcaApiBase(config.environment),
    credentials: () => ({
      binarySecurityToken: productionCertificate,
      secret: openSecret(productionSecretRef, { tenantId, egsUnitId, column: "production_secret_ref" }),
    }),
  };
}
