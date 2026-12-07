/**
 * Test-only fixtures for the gateway module. Imported by `*.test.ts` files only.
 */
import { randomBytes } from "node:crypto";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { setGatewayTransportForTests } from "./registry";
import { connectGateway } from "./config";
import { signPaymobObj } from "./paymob-hmac";
import type { GatewayTransport, TransportRequest, TransportResponse } from "./transport";
import { TransportError } from "./transport";

export function ensureCredentialsKey(): void {
  if (!process.env.PAYMENT_CREDENTIALS_KEY) process.env.PAYMENT_CREDENTIALS_KEY = randomBytes(32).toString("base64");
}

export const TEST_KEYS = {
  secretKey: "egy_sk_test_SECRETVALUE",
  publicKey: "egy_pk_test_PUBLICVALUE",
  apiKey: "APIKEYVALUE",
  hmacSecret: "HMACSECRETVALUE",
};
export const ALL_SECRET_VALUES = [TEST_KEYS.secretKey, TEST_KEYS.apiKey, TEST_KEYS.hmacSecret];

/**
 * What "Paymob" knows about each transaction a test callback was made for —
 * the inquiry API's answer. `paymobCallback` writes it; a successful refund or
 * void through `ScriptedPaymob` updates it, as Paymob's own record would.
 */
const PAYMOB_LEDGER = new Map<string, Record<string, unknown>>();

/**
 * A programmable Paymob: answers by URL, records every request. Installed as
 * the registry's transport, so the code under test runs the REAL PaymobGateway.
 */
export class ScriptedPaymob implements GatewayTransport {
  readonly sent: TransportRequest[] = [];
  profileId = "164295";
  private orderSeq = 500000;
  private txnSeq = 800000;
  intention: "ok" | "declined" | "timeout" = "ok";
  /** `timeout_after_success`: Paymob refunds, then the answer is lost (the "unknown" case). */
  action: "ok" | "declined" | "timeout" | "timeout_after_success" = "ok";
  /** What the transaction inquiry answers. */
  inquiry: "ok" | "timeout" | "not_found" = "ok";
  /** Fields the inquiry reports differently from the callback that was signed. */
  inquiryOverride: Record<string, unknown> = {};
  auth: "ok" | "unauthorized" | "timeout" = "ok";

  async send(req: TransportRequest): Promise<TransportResponse> {
    this.sent.push(req);
    const path = new URL(req.url).pathname;
    if (path === "/api/auth/tokens") {
      if (this.auth === "timeout") throw new TransportError("timeout");
      if (this.auth === "unauthorized") return { status: 401, body: { detail: "Incorrect credentials" } };
      return { status: 201, body: { token: "auth-token", profile: { id: Number(this.profileId) } } };
    }
    if (path === "/v1/intention/") {
      if (this.intention === "timeout") throw new TransportError("timeout");
      if (this.intention === "declined") return { status: 400, body: { detail: "bad" } };
      const orderId = ++this.orderSeq;
      return { status: 201, body: { id: `pi_test_${orderId}`, client_secret: `egy_csk_test_${orderId}`, intention_order_id: orderId, status: "intended" } };
    }
    const inquiry = /^\/api\/acceptance\/transactions\/(\d+)$/.exec(path);
    if (inquiry && req.method === "GET") {
      if (req.headers.Authorization !== "Bearer auth-token") return { status: 401, body: { detail: "Authentication credentials were not provided." } };
      if (this.inquiry === "timeout") throw new TransportError("timeout");
      const known = PAYMOB_LEDGER.get(inquiry[1]);
      if (this.inquiry === "not_found" || !known) return { status: 404, body: { detail: "Not found." } };
      return { status: 200, body: { refunded_amount_cents: 0, ...known, ...this.inquiryOverride } };
    }
    if (path.startsWith("/api/acceptance/")) {
      if (this.action === "timeout") throw new TransportError("timeout");
      if (this.action === "declined") return { status: 400, body: { message: "declined" } };
      const original = PAYMOB_LEDGER.get(String((req.body as { transaction_id: number }).transaction_id));
      if (original && path.endsWith("/refund")) {
        const amount = (req.body as { amount_cents: number }).amount_cents;
        PAYMOB_LEDGER.set(String(original.id), { ...original, is_refunded: true, refunded_amount_cents: Number(original.refunded_amount_cents ?? 0) + amount });
      }
      if (original && path.endsWith("/void")) PAYMOB_LEDGER.set(String(original.id), { ...original, is_voided: true });
      if (this.action === "timeout_after_success") throw new TransportError("timeout");
      return { status: 201, body: { id: ++this.txnSeq, success: true, pending: false } };
    }
    return { status: 404, body: null };
  }

  /** The gateway order id of the Nth intention created (1-based), from what was sent and answered. */
  lastGatewayOrderId(): string {
    return String(this.orderSeq);
  }
}

let n = 0;

export async function seedGatewayTenant(opts: { price?: string; mode?: "test" | "live"; connect?: boolean; card?: boolean; wallet?: boolean } = {}) {
  ensureCredentialsKey();
  const i = n++;
  const slug = `gw-${i}-${randomBytes(3).toString("hex")}`;
  const [t] = await db.insert(tenants).values({ slug, name: "Gateway Store", country: "EG", vertical: "restaurant" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true });
  const cat = await createCategory(t.id, { nameEn: "Food", nameAr: "أكل" });
  const prod = await createProduct(t.id, { nameEn: "Grill", nameAr: "مشويات", basePrice: opts.price ?? "120.00", categoryId: cat.id });
  await updateProduct(t.id, prod.id, { isPublished: true });
  const [owner] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `owner-${slug}@x.com`, status: "active" }).returning();

  const paymob = new ScriptedPaymob();
  paymob.profileId = String(164000 + i * 7 + Math.floor(Math.random() * 1000));
  setGatewayTransportForTests(paymob);
  if (opts.connect !== false) {
    await connectGateway({ tenantId: t.id, userId: owner.id }, {
      // Live by default: a test-mode store offers shoppers no online payment (#49 review).
      provider: "paymob", mode: opts.mode ?? "live", ...TEST_KEYS,
      cardIntegrationId: opts.card === false ? null : "4097558",
      walletIntegrationId: opts.wallet === false ? null : "5000001",
    });
  }
  return { tenant: t, tenantId: t.id, slug, branchId: branch.id, productId: prod.id, ownerId: owner.id, paymob };
}

/** A signed processed callback as Paymob would POST it for one of our attempts. */
export function paymobCallback(input: {
  profileId: string; gatewayOrderId: string; amountMinor: number; txnId?: number; currency?: string;
  success?: boolean; pending?: boolean; isLive?: boolean; isAuth?: boolean; isRefunded?: boolean; hasParent?: boolean;
  hmacSecret?: string; sourceType?: "card" | "wallet";
}): { body: string; query: URLSearchParams; txnId: number } {
  const txnId = input.txnId ?? 700000 + Math.floor(Math.random() * 100000);
  const obj: Record<string, unknown> = {
    id: txnId, pending: input.pending ?? false, amount_cents: input.amountMinor, success: input.success ?? true,
    is_auth: input.isAuth ?? false, is_capture: false, is_standalone_payment: true, is_voided: false,
    is_refunded: input.isRefunded ?? false, is_3d_secure: true, integration_id: input.sourceType === "wallet" ? 5000001 : 4097558,
    profile_id: Number(input.profileId), has_parent_transaction: input.hasParent ?? false,
    order: { id: Number(input.gatewayOrderId), merchant_order_id: "ignored" },
    created_at: "2026-12-07T10:00:00.000000", currency: input.currency ?? "EGP", is_live: input.isLive ?? true,
    owner: 1, error_occured: false, merchant_commission: 150,
    source_data: input.sourceType === "wallet" ? { pan: "01010101010", type: "wallet", sub_type: "wallet" } : { pan: "2346", type: "card", sub_type: "MasterCard" },
  };
  const hmac = signPaymobObj(obj, input.hmacSecret ?? TEST_KEYS.hmacSecret);
  PAYMOB_LEDGER.set(String(txnId), { ...obj, refunded_amount_cents: 0 });
  return { body: JSON.stringify({ type: "TRANSACTION", obj }), query: new URLSearchParams({ hmac }), txnId };
}
