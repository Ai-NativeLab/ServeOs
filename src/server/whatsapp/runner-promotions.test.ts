import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { orderPromotions } from "@/server/promotions/schema";
import { createPromotion } from "@/server/promotions/service";
import { setVatEnabled } from "@/server/tenancy/settings";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { FakeWhatsAppProvider } from "./fake-provider";
import { handleInbound } from "./runner";
import { seedWhatsappContext, inboundText, inboundTap } from "./test-helpers";

const WA = "201111111111";

describe("WhatsApp orders and automatic offers (#225)", () => {
  it("prices the chat order with the same offers placeOrder applies, so it is placed, not refused", async () => {
    const { account, tenantId, categoryId, productId } = await seedWhatsappContext();
    await setVatEnabled(tenantId, false);
    await createPromotion(tenantId, { nameEn: "Chat deal", type: "percentage", value: "25", channels: ["whatsapp"] }, { fingerprint: emptyFingerprint() });
    const p = new FakeWhatsAppProvider();
    await handleInbound(account, inboundText("menu"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "start", "go"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "cat", categoryId), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "add", productId), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "checkout", "x"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "ful", "pickup"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "name", "profile"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "confirm", "yes"), p);

    const [order] = await withTenant(tenantId, (tx) => tx.select().from(orders));
    expect(order.total).toBe("75.00");
    const promos = await withTenant(tenantId, (tx) => tx.select().from(orderPromotions).where(eq(orderPromotions.orderId, order.id)));
    expect(promos).toHaveLength(1);
    expect(promos[0].customerPhone).toBe("+201111111111");
  });
});
