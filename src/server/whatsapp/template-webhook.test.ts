import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { withTenant } from "@/db/with-tenant";
import { whatsappTemplates } from "./schema";
import { parseTemplateUpdates } from "./payload";
import { ingestWebhook } from "./ingest";
import { FakeWhatsAppProvider } from "./fake-provider";
import { seedWhatsappContext } from "./test-helpers";

const SECRET = "app-secret";
const sign = (b: string) => "sha256=" + createHmac("sha256", SECRET).update(b).digest("hex");
process.env.WHATSAPP_APP_SECRET = SECRET;

/** Meta's `message_template_status_update` shape: the WABA id is the ENTRY id,
 *  and there is no phone-number metadata at all. */
const templateEvent = (wabaId: string, event: string, over: Record<string, unknown> = {}) => ({
  object: "whatsapp_business_account",
  entry: [{
    id: wabaId, time: 1751247548,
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
      event: "APPROVED", templateId: "1689556908129832", reason: "NONE",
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
