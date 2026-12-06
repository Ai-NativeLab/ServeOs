import { describe, it, expect, vi, afterEach } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { auditLogs } from "./audit.schema";
import { raisePlatformAlert } from "./alerts";

const HOUR = 60 * 60_000;
const alerts = () => db.select().from(auditLogs);

afterEach(() => vi.restoreAllMocks());

describe("platform alerts", () => {
  it("raises one alert for a cause, where the platform console lists activity", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const [t] = await db.insert(tenants).values({ slug: "al-1", name: "T", country: "EG" }).returning();

    expect(await raisePlatformAlert({ key: "customer_message_send_failed", cause: "RESEND_API_KEY is not set", tenantId: t.id, metadata: { what: "password_reset_email" } })).toBe(true);

    const [row] = await alerts();
    expect(row).toMatchObject({
      action: "alert.customer_message_send_failed", target: "RESEND_API_KEY is not set", tenantId: t.id, actorUserId: null,
      metadata: { what: "password_reset_email" },
    });
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("stays quiet about the same cause for an hour, however many times it happens or at how many stores", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const start = new Date(Date.now() - 2 * HOUR);
    const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
    const raise = (cause: string, now: Date) => raisePlatformAlert({ key: "customer_message_send_failed", cause, now });

    expect(await raise("Resend send failed: 500", at(0))).toBe(true);
    expect(await raise("Resend send failed: 500", at(5))).toBe(false);
    expect(await raise("Resend send failed: 500", at(59))).toBe(false);
    expect(await raise("Resend send failed: 401", at(10))).toBe(true); // a different cause is news
    expect(await raise("Resend send failed: 500", at(61))).toBe(true); // an hour on, it still is
    expect(await alerts()).toHaveLength(3);
  });

  it("raises once when the same failure lands many times at the same moment", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = new Date();
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      raisePlatformAlert({ key: "customer_message_send_failed", cause: "provider down", now })));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await alerts()).toHaveLength(1);
  });
});
