import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { users } from "@/server/auth/schema";
import { tenants } from "@/server/tenancy/schema";
import { requestPlanUpgrade } from "@/server/tenancy/settings";
import { createEnquiry, recentlyEnquired } from "@/server/enquiries/service";
import { activeEmailProvider, type EmailProvider } from "@/server/email";
import type { AuditActorInput } from "@/server/audit/service";

/**
 * The route to a plan for a tenant that cannot invoice itself — today, one
 * billing in a currency whose prices are still provisional (SAR).
 *
 * It is the EXISTING enquiry path, both halves of it, rather than a new one:
 * the upgrade request is recorded on the tenant (`requestPlanUpgrade`, which
 * audits it and is what billing settings shows as "Requested"), and sales get
 * the same plan enquiry a prospect on the pricing page would send
 * (`createEnquiry`: a `plan_enquiries` row first, then the sales-inbox email,
 * replyable to the requester). A repeat within a few minutes records nothing
 * new for sales, exactly as the public form does.
 */
export async function requestPlanByEnquiry(
  tenantId: string,
  planKey: string,
  requesterUserId: string,
  audit?: AuditActorInput,
  provider: EmailProvider = activeEmailProvider(),
): Promise<{ emailed: boolean }> {
  await requestPlanUpgrade(tenantId, planKey, audit);

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  const [user] = await db.select().from(users).where(eq(users.id, requesterUserId)).limit(1);
  const email = user?.email ?? tenant?.contactEmail ?? null;
  // No address to reply to: the request is on the tenant for an admin to see,
  // but an enquiry email with nowhere to answer is not worth sending.
  if (!tenant || !user || !email) return { emailed: false };
  if (await recentlyEnquired(email, planKey)) return { emailed: false };

  const { emailed } = await createEnquiry({
    planKey,
    name: user.name,
    businessName: tenant.name,
    phone: user.phone ?? "",
    email,
    locale: tenant.defaultLocale === "en" ? "en" : "ar",
    ip: null,
  }, provider);
  return { emailed };
}
