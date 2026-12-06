import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { openShiftForCtx, seedPosContext } from "@/server/pos/test-helpers";
import { recordSale } from "@/server/pos/record-sale";
import { zatcaEgsUnits, zatcaTenantConfig } from "../schema";
import { sealSecret } from "../secrets";
import { testSigner } from "./test-signer";

/** A throwaway key-encryption key for tests — set once per process. */
export function installTestKek(): void {
  process.env.ZATCA_KEK_TEST = Buffer.alloc(32, 9).toString("base64");
  process.env.ZATCA_KEK_CURRENT = "TEST";
}

export type SaudiPos = Awaited<ReturnType<typeof seedPosContext>> & { unitId: string };

let n = 0;

/**
 * A Saudi tenant with an open till. With `activation: "active"` (the default)
 * it also has a ZATCA tax registration and one ACTIVE server-side EGS unit
 * holding the runtime test key — i.e. the state real onboarding would leave
 * behind, reached without calling ZATCA.
 */
export async function seedSaudiPos(
  opts: { activation?: "active" | "pending" | "none" } = {},
): Promise<SaudiPos> {
  installTestKek();
  const pos = await seedPosContext("owner");
  await db.update(tenants).set({ country: "SA", currency: "SAR", timezone: "Asia/Riyadh" }).where(eq(tenants.id, pos.tenantId));
  await openShiftForCtx(pos.ctx);
  const pricing = await getCheckoutPricing(pos.tenantId); // 15% once the tenant is Saudi
  const total = computeCartTotals(pricing, [{ unitPrice: 100, quantity: 1 }], 0).total;
  const activation = opts.activation ?? "active";
  let unitId = "";
  if (activation !== "none") {
    const signer = testSigner();
    unitId = await withTenant(pos.tenantId, async (tx) => {
      const [unit] = await tx.insert(zatcaEgsUnits).values({
        tenantId: pos.tenantId, name: "Central", egsSerial: "1-ServeOS|2-test|3-central", status: "active",
        // ZATCA hands the certificate over base64-encoded once more (`binarySecurityToken`).
        productionCertificate: Buffer.from(signer.certificate, "utf8").toString("base64"),
      }).returning({ id: zatcaEgsUnits.id });
      await tx.update(zatcaEgsUnits).set({
        privateKeyRef: sealSecret(signer.privateKeyPem, { tenantId: pos.tenantId, egsUnitId: unit.id, column: "private_key_ref" }),
        productionSecretRef: sealSecret("test-secret", { tenantId: pos.tenantId, egsUnitId: unit.id, column: "production_secret_ref" }),
      }).where(eq(zatcaEgsUnits.id, unit.id));
      await tx.insert(zatcaTenantConfig).values({
        tenantId: pos.tenantId, vatNumber: "399999999900003", sellerNameAr: "مطعم الاختبار", sellerNameEn: "Test Diner",
        sellerId: "1010010000",
        addressJson: { street: "الأمير سلطان", buildingNumber: "2322", district: "المربع", city: "الرياض", postalCode: "23333" },
        activationStatus: activation, defaultEgsUnitId: unit.id,
        ...(activation === "active" ? { activatedAt: new Date() } : {}),
      });
      return unit.id;
    });
  }
  return { ...pos, total, unitId };
}

/** Rings one unit of the seeded product (100.00 + 15% VAT) at the till. */
export async function ringSale(pos: SaudiPos, quantity = 1) {
  const pricing = await getCheckoutPricing(pos.tenantId);
  const total = computeCartTotals(pricing, [{ unitPrice: 100, quantity }], 0).total;
  const id = `sa-${n++}`;
  return recordSale(pos.ctx, {
    clientOrderId: id,
    lines: [{ productId: pos.productId, quantity, selectedOptionIds: [] }],
    expectedTotal: total,
    payments: [{ clientPaymentId: `${id}-p`, method: "cash", amount: total, tenderedAmount: total }],
  });
}
