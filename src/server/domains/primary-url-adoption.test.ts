import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { FakeEmailProvider } from "@/server/email";
import { registerCustomer } from "@/server/customers/service";
import { requestPasswordReset } from "@/server/customers/password-reset";
import { sendEmailVerification } from "@/server/customers/email-verification";

/**
 * The absolute links this branch builds come from storePrimaryUrl (#234): a
 * store whose custom domain is live sends its customers there; any other
 * store's links are exactly what they were.
 */
async function shop(slug: string, custom: { customDomain: string; customDomainLive: boolean } | null) {
  const [t] = await db.insert(tenants).values({
    slug, name: "Roma Pizza", country: "EG", vertical: "restaurant", ...(custom ?? {}),
  }).returning();
  const customer = await registerCustomer(t.id, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
  return { tenantId: t.id, customer };
}

describe("customer email links use the store's primary address", () => {
  it("password reset and email verification point at the live custom domain", async () => {
    const { tenantId, customer } = await shop("pu-1", { customDomain: "www.mystore.com", customDomainLive: true });
    const mail = new FakeEmailProvider();
    await requestPasswordReset(tenantId, "ahmed@x.com", { ip: "1.1.1.1", locale: "en", provider: mail });
    await sendEmailVerification(tenantId, customer.id, { ip: "1.1.1.1", locale: "en", provider: mail });
    expect(mail.sent[0].html).toContain("https://www.mystore.com/account/reset?token=");
    expect(mail.sent[1].html).toContain("https://www.mystore.com/account/verify?token=");
  });

  it("stay on the slug address while the custom domain is not live", async () => {
    const { tenantId } = await shop("pu-2", { customDomain: "www.mystore.com", customDomainLive: false });
    const mail = new FakeEmailProvider();
    await requestPasswordReset(tenantId, "ahmed@x.com", { ip: "1.1.1.1", locale: "en", provider: mail });
    expect(mail.sent[0].html).toContain("http://pu-2.serveos.localhost:3000/account/reset?token=");
  });
});
