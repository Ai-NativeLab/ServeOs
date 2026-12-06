import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { withTenant } from "@/db/with-tenant";
import { eq } from "drizzle-orm";
import { auditEvents } from "@/server/audit/schema";
import { whatsappTemplates } from "./schema";
import { syncTemplates } from "./templates";
import { parseTemplateUpdates } from "./payload";
import { ingestWebhook } from "./ingest";
import { FakeWhatsAppProvider } from "./fake-provider";
import { seedWhatsappContext } from "./test-helpers";

const SECRET = "app-secret";
const sign = (b: string) => "sha256=" + createHmac("sha256", SECRET).update(b).digest("hex");
process.env.WHATSAPP_APP_SECRET = SECRET;

/** Meta's `message_template_status_update` shape: the WABA id is the ENTRY id,
 *  and there is no phone-number metadata at all. */
const templateEvent = (wabaId: string, event: string, over: Record<string, unknown> = {}, time = 1751247548) => ({
  object: "whatsapp_business_account",
  entry: [{
    id: wabaId, time,
    changes: [{
      field: "message_template_status_update",
      value: {
        event, message_template_id: 1689556908129832,
        message_template_name: "order_confirmed", message_template_language: "en_US",
        reason: "NONE", ...over,
      },
    }],
  }],
});

describe("parseTemplateUpdates", () => {
  it("reads the business account from the entry id and the template from the value", () => {
    expect(parseTemplateUpdates(templateEvent("waba-1", "APPROVED"))).toEqual([{
      wabaId: "waba-1", name: "order_confirmed", language: "en_US",
      event: "APPROVED", templateId: "1689556908129832", reason: "NONE", at: 1751247548,
    }]);
  });

  it("ignores every other webhook field, and junk", () => {
    expect(parseTemplateUpdates({
      entry: [{ id: "w", changes: [{ field: "messages", value: { metadata: { phone_number_id: "pn" } } }] }],
    })).toEqual([]);
    expect(parseTemplateUpdates(null)).toEqual([]);
    expect(parseTemplateUpdates(templateEvent("w", "APPROVED", { message_template_name: undefined }))).toEqual([]);
  });
});

describe("ingestWebhook: template status updates", () => {
  it("records an approval against the tenant that connected that business account", async () => {
    const { account, tenantId } = await seedWhatsappContext();
    const body = JSON.stringify(templateEvent(account.wabaId, "APPROVED"));

    await ingestWebhook(body, sign(body), new FakeWhatsAppProvider());

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "order_confirmed", language: "en_US", status: "approved" });
  });

  it("refuses an unsigned template update", async () => {
    const { account, tenantId } = await seedWhatsappContext();
    const body = JSON.stringify(templateEvent(account.wabaId, "APPROVED"));

    await expect(ingestWebhook(body, null, new FakeWhatsAppProvider())).rejects.toThrow(/signature/i);

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates));
    expect(rows).toHaveLength(0);
  });
});

describe("ingestWebhook: template updates that arrive twice or out of order", () => {
  const send = async (wabaId: string, event: string, time: number) => {
    const body = JSON.stringify(templateEvent(wabaId, event, {}, time));
    await ingestWebhook(body, sign(body), new FakeWhatsAppProvider());
  };
  const audits = (tenantId: string) => withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(eq(auditEvents.action, "whatsapp.template_status_changed")));

  it("applies a redelivered event once", async () => {
    const { account, tenantId } = await seedWhatsappContext();

    await send(account.wabaId, "APPROVED", 1751247548);
    await send(account.wabaId, "APPROVED", 1751247548);

    expect(await audits(tenantId)).toHaveLength(1);
  });

  it("does not let an older PAUSED undo a newer APPROVED", async () => {
    const { account, tenantId } = await seedWhatsappContext();

    await send(account.wabaId, "APPROVED", 1751247600);
    await send(account.wabaId, "PAUSED", 1751247500); // happened earlier, delivered later

    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates));
    expect(row.status).toBe("approved");
    expect(await audits(tenantId)).toHaveLength(1);
  });

  it("applies events in the order they happened when delivered in that order", async () => {
    const { account, tenantId } = await seedWhatsappContext();

    await send(account.wabaId, "APPROVED", 1751247500);
    await send(account.wabaId, "PAUSED", 1751247600);

    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates));
    expect(row).toMatchObject({ status: "paused", previousStatus: "approved" });
  });

  it("ignores a webhook older than the last sync from Meta", async () => {
    const { account, tenantId } = await seedWhatsappContext();
    const meta = new FakeWhatsAppProvider();
    meta.templates.set(account.wabaId, [{ id: "1", name: "order_confirmed", language: "en_US", status: "APPROVED" }]);
    await syncTemplates(account, meta);

    await send(account.wabaId, "PENDING", Math.floor(Date.now() / 1000) - 3600);

    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates));
    expect(row.status).toBe("approved");
  });
});

describe("syncTemplates", () => {
  it("marks a stored template Meta no longer lists as deleted, and is quiet when nothing changed", async () => {
    const { account, tenantId } = await seedWhatsappContext();
    const meta = new FakeWhatsAppProvider();
    meta.templates.set(account.wabaId, [{ id: "1", name: "order_confirmed", language: "en_US", status: "APPROVED" }]);

    expect(await syncTemplates(account, meta)).toBe(1);
    expect(await syncTemplates(account, meta)).toBe(0);

    meta.templates.set(account.wabaId, []);
    expect(await syncTemplates(account, meta)).toBe(1);
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates));
    expect(row.status).toBe("deleted");
  });
});
