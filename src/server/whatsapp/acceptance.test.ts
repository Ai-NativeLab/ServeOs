import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { whatsappStatusQueue } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { CloudApiProvider } from "./cloud-api-provider";
import { connectAccount } from "./connect";
import { drainWhatsappStatus } from "./status-worker";
import { recordTemplateStatus } from "./templates";
import { handleInbound } from "./runner";
import { inboundText } from "./test-helpers";

/**
 * #218's definition of done, end to end:
 *   "a merchant connects a number without developer help, and a customer who
 *    ordered on the web gets a 'confirmed' message within five minutes."
 *
 * Meta is played by FakeWhatsAppProvider (and, for the one test that goes
 * through the real Cloud provider, by a stand-in for `fetch`). Everything else
 * — plan checks, linking, the encrypted token, ordering, the queue, the worker
 * — is the production code. "Within five minutes" is the worker's cadence: the
 * assertion is that ONE worker tick, run straight after the order is
 * confirmed, sends the message, i.e. nothing delays it past the next tick.
 */
const audit = {
  fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
};

const ENV = {
  WHATSAPP_APP_ID: "1234567890",
  WHATSAPP_APP_SECRET: "app-secret",
  WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: "cfg-987",
  WHATSAPP_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(ENV)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

let n = 0;
/** A store with a menu and a staff user — and NO WhatsApp number yet. */
async function seedStore() {
  const i = n++;
  const [t] = await db.insert(tenants).values({
    slug: `wa-acc-${i}`, name: "Roma", country: "EG", vertical: "restaurant", status: "active",
  }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const category = await createCategory(t.id, { nameEn: "Pizza", nameAr: "بيتزا" });
  const product = await createProduct(t.id, {
    categoryId: category.id, nameEn: "Margherita", nameAr: "مارغريتا", basePrice: "100",
  });
  await updateProduct(t.id, product.id, { isPublished: true });
  const [staff] = await db.insert(users).values({
    tenantId: t.id, name: "Staff", email: `staff-acc-${i}@x.com`, status: "active",
  }).returning();
  return { tenantId: t.id, branchId: branch.id, productId: product.id, staffId: staff.id, i };
}

async function merchantConnects(tenantId: string, i: number, meta: FakeWhatsAppProvider) {
  meta.onExchange(`signup-code-${i}`, {
    wabaId: `waba-acc-${i}`, phoneNumberId: `pn-acc-${i}`, displayPhoneNumber: "+20 10 5555 0000",
    accessToken: `business-token-${i}`,
  });
  return connectAccount(tenantId, `signup-code-${i}`, audit, meta);
}

async function webCustomerOrdersAndStaffConfirm(s: Awaited<ReturnType<typeof seedStore>>) {
  const order = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
    channel: "web", whatsappOptIn: true, lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
  });
  await transitionStatus(s.tenantId, order.orderId, "confirmed", s.staffId);
  return order;
}

describe("#218 done-when", () => {
  it("merchant connects; a web customer who messaged the number gets 'confirmed' on the next worker tick", async () => {
    const store = await seedStore();
    const meta = new FakeWhatsAppProvider();
    const account = await merchantConnects(store.tenantId, store.i, meta);

    // The customer tapped the storefront's click-to-chat link and said hello,
    // which opens Meta's 24-hour window on the connected number.
    await handleInbound(account, { ...inboundText("hello"), waId: "201012345678", timestamp: Math.floor(Date.now() / 1000) }, meta);
    const order = await webCustomerOrdersAndStaffConfirm(store);
    const before = meta.sent.length;

    const tick = await drainWhatsappStatus(meta);

    expect(tick.sent).toBe(1);
    const sent = meta.sent.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].waId).toBe("201012345678");
    expect(sent[0].msg).toEqual({ kind: "text", body: expect.stringMatching(new RegExp(`#${order.orderNumber} is confirmed`)) });
  });

  it("merchant connects; a web customer who never messaged gets 'confirmed' by template once Meta approves it", async () => {
    const store = await seedStore();
    const meta = new FakeWhatsAppProvider();
    const account = await merchantConnects(store.tenantId, store.i, meta);
    await recordTemplateStatus(account.wabaId, {
      name: "order_confirmed", language: "en", event: "APPROVED", templateId: "1", reason: null,
    });
    const order = await webCustomerOrdersAndStaffConfirm(store);

    const tick = await drainWhatsappStatus(meta);

    expect(tick.sent).toBe(1);
    expect(meta.sent).toEqual([{
      waId: "201012345678", from: account.phoneNumberId,
      msg: { kind: "template", name: "order_confirmed", language: "en", bodyParams: [String(order.orderNumber), "Roma"] },
    }]);
  });

  it("before any template is approved, that same customer is skipped with the reason recorded — not messaged, not lost silently", async () => {
    const store = await seedStore();
    const meta = new FakeWhatsAppProvider();
    await merchantConnects(store.tenantId, store.i, meta);
    await webCustomerOrdersAndStaffConfirm(store);

    const tick = await drainWhatsappStatus(meta);

    expect(tick).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(meta.sent).toHaveLength(0);
    const [row] = await withTenant(store.tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(row).toMatchObject({ status: "skipped", skipReason: "template_required" });
  });

  it("a store that never connected a number messages nobody", async () => {
    const store = await seedStore();
    await webCustomerOrdersAndStaffConfirm(store);
    const meta = new FakeWhatsAppProvider();

    expect(await drainWhatsappStatus(meta)).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(meta.sent).toHaveLength(0);
  });

  it("the real Cloud provider sends with the token stored at connect time — no per-tenant env var", async () => {
    const store = await seedStore();
    const meta = new FakeWhatsAppProvider();
    const account = await merchantConnects(store.tenantId, store.i, meta);

    const calls: { url: string; auth: string | null; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(input), auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify({ messages: [{ id: "wamid.real.1" }] }), { status: 200 });
    });

    const wamid = await new CloudApiProvider().send(account, "201012345678", { kind: "text", body: "hi" });

    expect(wamid).toBe("wamid.real.1");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(new RegExp(`/pn-acc-${store.i}/messages$`));
    expect(calls[0].auth).toBe(`Bearer business-token-${store.i}`);
    expect(calls[0].body).toMatchObject({ to: "201012345678", type: "text" });
  });
});
