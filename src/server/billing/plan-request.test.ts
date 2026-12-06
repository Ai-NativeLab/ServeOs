import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { users } from "@/server/auth/schema";
import { FakeEmailProvider } from "@/server/email/fake-provider";
import { planEnquiries } from "@/server/enquiries/schema";
import { registerTenant } from "@/server/onboarding/service";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { getUpgradeRequest } from "@/server/tenancy/settings";
import { requestPlanByEnquiry } from "./plan-request";

let provider: FakeEmailProvider;
let previousInbox: string | undefined;

beforeEach(() => {
  previousInbox = process.env.SALES_INBOX_EMAIL;
  process.env.SALES_INBOX_EMAIL = "sales@serveos.tech";
  provider = new FakeEmailProvider();
});
afterEach(() => {
  if (previousInbox === undefined) delete process.env.SALES_INBOX_EMAIL;
  else process.env.SALES_INBOX_EMAIL = previousInbox;
});

async function saudiTenant() {
  await seedDefaultPlans();
  return registerTenant({
    restaurantName: "Riyadh Grill", slug: "riyadh-grill", country: "SA", ownerName: "Faisal", email: "faisal@riyadh.test", password: "x", vertical: "restaurant",
  });
}

describe("a tenant that cannot self-serve asks for a plan through the enquiry path", () => {
  it("records the request on the tenant and sends sales an enquiry they can reply to", async () => {
    const { tenantId, ownerUserId } = await saudiTenant();

    const res = await requestPlanByEnquiry(tenantId, "growth", ownerUserId, undefined, provider);

    expect(res.emailed).toBe(true);
    expect((await getUpgradeRequest(tenantId))?.planKey).toBe("growth");
    const [lead] = await db.select().from(planEnquiries);
    expect(lead).toMatchObject({ planKey: "growth", businessName: "Riyadh Grill", name: "Faisal", email: "faisal@riyadh.test", status: "sent" });
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].replyTo).toBe("faisal@riyadh.test");
  });

  it("does not send sales the same request twice in a row", async () => {
    const { tenantId, ownerUserId } = await saudiTenant();
    await requestPlanByEnquiry(tenantId, "growth", ownerUserId, undefined, provider);
    const again = await requestPlanByEnquiry(tenantId, "growth", ownerUserId, undefined, provider);
    expect(again.emailed).toBe(false);
    expect(await db.select().from(planEnquiries)).toHaveLength(1);
    expect(provider.sent).toHaveLength(1);
  });

  it("still records the request when the requester has no email address to reply to", async () => {
    const { tenantId, ownerUserId } = await saudiTenant();
    await db.update(users).set({ email: null, phone: "+966500000000" }).where(eq(users.id, ownerUserId));
    const res = await requestPlanByEnquiry(tenantId, "growth", ownerUserId, undefined, provider);
    expect(res.emailed).toBe(false);
    expect((await getUpgradeRequest(tenantId))?.planKey).toBe("growth");
    expect(provider.sent).toHaveLength(0);
  });
});
