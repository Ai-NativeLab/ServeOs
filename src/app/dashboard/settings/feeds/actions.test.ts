import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DashboardContext } from "@/server/auth/dashboard-context";

const redirectMock = vi.fn((path: string) => {
  const err = new Error(`NEXT_REDIRECT: ${path}`) as Error & { digest: string };
  err.digest = `NEXT_REDIRECT;replace;${path};307;;`;
  throw err;
});
vi.mock("next/navigation", () => ({ redirect: (path: string) => redirectMock(path) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const requireDashboardUserMock = vi.fn();
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: () => requireDashboardUserMock(),
}));
vi.mock("@/server/audit/action-context", () => ({ actionAudit: async () => ({ actorUserId: "u-1" }) }));

const setFeedsEnabled = vi.fn();
const rotateFeedKey = vi.fn();
const refreshFeed = vi.fn();
vi.mock("@/server/feeds", () => ({
  setFeedsEnabled: (...a: unknown[]) => setFeedsEnabled(...a),
  rotateFeedKey: (...a: unknown[]) => rotateFeedKey(...a),
  refreshFeed: (...a: unknown[]) => refreshFeed(...a),
}));

import { updateFeedsAction, rotateFeedKeyAction, refreshFeedAction } from "./actions";
import { FeedBusyError } from "@/server/feeds/errors";

const ctx = (role: string) => ({ user: { id: "u-1" }, tenantId: "t-1", tenant: {}, roleKeys: [role] }) as unknown as DashboardContext;
const form = (entries: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("product feed actions", () => {
  it("refuse a user without feeds:manage before touching anything", async () => {
    requireDashboardUserMock.mockResolvedValue(ctx("staff"));
    await expect(updateFeedsAction(form({ meta: "on" }))).rejects.toThrow(/NEXT_REDIRECT/);
    await expect(rotateFeedKeyAction(form({ confirm: "on" }))).rejects.toThrow(/NEXT_REDIRECT/);
    await expect(refreshFeedAction(form({ vendor: "meta" }))).rejects.toThrow(/NEXT_REDIRECT/);
    expect(redirectMock).toHaveBeenCalledWith("/dashboard/denied?permission=feeds%3Amanage");
    expect(setFeedsEnabled).not.toHaveBeenCalled();
    expect(rotateFeedKey).not.toHaveBeenCalled();
    expect(refreshFeed).not.toHaveBeenCalled();
  });

  it("let a manager switch feeds and refresh one", async () => {
    requireDashboardUserMock.mockResolvedValue(ctx("manager"));
    await updateFeedsAction(form({ meta: "on", tiktok: "on" }));
    expect(setFeedsEnabled).toHaveBeenCalledWith("t-1", { meta: true, google: false, tiktok: true }, { actorUserId: "u-1" });
    await refreshFeedAction(form({ vendor: "google" }));
    expect(refreshFeed).toHaveBeenCalledWith("t-1", "google", { actorUserId: "u-1" });
    expect(await refreshFeedAction(form({ vendor: "snap" }))).toEqual({ error: "Unknown feed." });
  });

  it("rotate only once the box is ticked", async () => {
    requireDashboardUserMock.mockResolvedValue(ctx("owner"));
    expect(await rotateFeedKeyAction(form({}))).toMatchObject({ error: expect.stringContaining("confirm") });
    expect(rotateFeedKey).not.toHaveBeenCalled();
    await rotateFeedKeyAction(form({ confirm: "on" }));
    expect(rotateFeedKey).toHaveBeenCalledWith("t-1", { actorUserId: "u-1" });
  });

  it("tell the owner to try again while a feed fetch is rebuilding the same feed", async () => {
    requireDashboardUserMock.mockResolvedValue(ctx("owner"));
    refreshFeed.mockRejectedValueOnce(new FeedBusyError());
    expect(await refreshFeedAction(form({ vendor: "meta" }))).toEqual({ error: "This feed is being rebuilt right now. Try again in a minute." });
  });
});
