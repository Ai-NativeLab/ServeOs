import { describe, it, expect } from "vitest";
import { feedFooter, feedHeader, renderItem } from "@/lib/feeds/format";
import { setVatEnabled } from "@/server/tenancy";
import { loadFeedContext } from "./catalog";
import { collectFeed, seedFeedStore, parseRssItems } from "./test-helpers";
import { META_REQUIRED_FIELDS, META_RSS_ROOT, META_VARIANT_FIELD } from "./meta-spec.fixture";

/**
 * Done when (#240): a store's Meta feed carries every field Meta documents for
 * a product, in Meta's vocabulary and limits, and lists every eligible
 * published product.
 */
describe("S8 done-when: the Meta feed", () => {
  it("validates against Meta's documented fields and lists every eligible published product", async () => {
    const s = await seedFeedStore("feed-done");
    await setVatEnabled(s.tenant.id, false);
    const ctx = await loadFeedContext(s.tenant.id);
    const { items } = await collectFeed(ctx);
    const doc = feedHeader("meta", { title: ctx.storeName, link: ctx.origin })
      + items.map((i) => renderItem("meta", i)).join("") + feedFooter("meta");

    expect(doc.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(doc).toContain(META_RSS_ROOT);
    // No bare ampersand anywhere: every one starts an entity.
    expect(doc).not.toMatch(/&(?!(amp|lt|gt|quot|apos);)/);

    const parsed = parseRssItems(doc);
    for (const item of parsed) {
      for (const [field, rule] of Object.entries(META_REQUIRED_FIELDS)) {
        const v = item[field];
        expect(v, `${item.id}: ${field} present`).toBeTruthy();
        if (rule.maxLength) expect(Array.from(v).length, `${item.id}: ${field} length`).toBeLessThanOrEqual(rule.maxLength);
        if (rule.values) expect(rule.values, `${item.id}: ${field} value`).toContain(v);
        if (rule.pattern) expect(v, `${item.id}: ${field} format`).toMatch(rule.pattern);
      }
      if (item.item_group_id) expect(item.item_group_id.length).toBeLessThanOrEqual(META_VARIANT_FIELD.item_group_id.maxLength);
    }

    // Every eligible published product: the two simple items and both active
    // variants of the shirt (grouped), and nothing else.
    expect(parsed.map((i) => i.id).sort()).toEqual(
      [s.eligible.margherita.id, s.eligible.soldOut.id, s.eligible.small.id, s.eligible.large.id].sort(),
    );
    expect(parsed.filter((i) => i.item_group_id === s.shirt.id)).toHaveLength(2);
    expect(parsed.find((i) => i.id === s.eligible.soldOut.id)!.availability).toBe("out of stock");
    expect(parsed.find((i) => i.id === s.eligible.margherita.id)!.description).toBe("Tomato & mozzarella");
  });
});
