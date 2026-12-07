import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { resolveHomeLayout } from "./storefront";
import { ensureHomePage, publishPage, savePageDraft } from "./service";
import { defaultDocument } from "./sections";

let n = 0;
async function tenant() {
  const [t] = await db.insert(tenants).values({ slug: `sfp-${n++}`, name: "T", country: "EG" }).returning();
  return t.id;
}
const faqFirst = { ...defaultDocument("home"), sections: [{ id: "faq001", type: "faq", hidden: false, settings: {} }, ...defaultDocument("home").sections] };

describe("resolveHomeLayout", () => {
  it("a store without a published layout gets null (the original home page), live and in preview", async () => {
    const id = await tenant();
    expect(await resolveHomeLayout(id, "live")).toBeNull();
    expect(await resolveHomeLayout(id, "preview")).toBeNull();
    await ensureHomePage(id);
    expect(await resolveHomeLayout(id, "live")).toBeNull();
  });

  it("shoppers get the published layout; a verified preview gets the draft", async () => {
    const id = await tenant();
    const page = await ensureHomePage(id);
    await publishPage(id, page, undefined, defaultDocument("home"));
    await savePageDraft(id, page, faqFirst);
    expect((await resolveHomeLayout(id, "live"))?.sections[0].type).toBe("banners");
    expect((await resolveHomeLayout(id, "preview"))?.sections[0].type).toBe("faq");
    // An expired preview link shows the live store, never the draft.
    expect((await resolveHomeLayout(id, "expired"))?.sections[0].type).toBe("banners");
  });

  it("a read failure degrades to the original home page", async () => {
    expect(await resolveHomeLayout("not-a-uuid", "live")).toBeNull();
  });
});
