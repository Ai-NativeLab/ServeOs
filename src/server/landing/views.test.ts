import { describe, it, expect } from "vitest";
import { createLandingPage, getLandingForEditor, publishLanding, recordLandingView, listLandingPages, isCountedVisitor } from "./index";
import { landingStore } from "./test-helpers";

async function live() {
  const s = await landingStore();
  const id = await createLandingPage(s.tenantId, { productId: s.productId, slug: "mug" }, s.audit);
  await publishLanding(s.tenantId, id, s.audit, (await getLandingForEditor(s.tenantId, id)).draft);
  return { ...s, id };
}
const views = async (tenantId: string) => (await listLandingPages(tenantId))[0].views;
const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";

describe("landing page views (#239)", () => {
  it("one visitor counts once a day, however often they reload", async () => {
    const s = await live();
    const day = new Date("2026-12-08T10:00:00Z");
    expect(await recordLandingView(s.tenantId, s.id, { ip: "203.0.113.7", userAgent: phone }, day)).toBe(true);
    expect(await recordLandingView(s.tenantId, s.id, { ip: "203.0.113.7", userAgent: phone }, new Date("2026-12-08T22:00:00Z"))).toBe(false);
    expect(await views(s.tenantId)).toBe(1);
  });

  it("another visitor, or the same one the next day, counts again", async () => {
    const s = await live();
    await recordLandingView(s.tenantId, s.id, { ip: "203.0.113.7", userAgent: phone }, new Date("2026-12-08T10:00:00Z"));
    await recordLandingView(s.tenantId, s.id, { ip: "198.51.100.2", userAgent: phone }, new Date("2026-12-08T10:00:00Z"));
    await recordLandingView(s.tenantId, s.id, { ip: "203.0.113.7", userAgent: phone }, new Date("2026-12-09T10:00:00Z"));
    expect(await views(s.tenantId)).toBe(3);
  });

  it("bots, link previews and requests with no user agent are not counted", async () => {
    const s = await live();
    for (const userAgent of [
      "facebookexternalhit/1.1", "WhatsApp/2.23.20.0 A", "Twitterbot/1.0", "TelegramBot (like TwitterBot)",
      "Slackbot-LinkExpanding 1.0", "Mozilla/5.0 (compatible; Googlebot/2.1)", "LinkedInBot/1.0", "Discordbot/2.0", "",
    ]) {
      expect(isCountedVisitor({ ip: "203.0.113.7", userAgent }), userAgent).toBe(false);
      expect(await recordLandingView(s.tenantId, s.id, { ip: "203.0.113.7", userAgent }), userAgent).toBe(false);
    }
    expect(await views(s.tenantId)).toBe(0);
  });
});
