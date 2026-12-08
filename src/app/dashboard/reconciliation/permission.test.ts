import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DashboardContext } from "@/server/auth/dashboard-context";

const redirectMock = vi.fn((path: string) => {
  const err = new Error(`NEXT_REDIRECT: ${path}`) as Error & { digest: string };
  err.digest = `NEXT_REDIRECT;replace;${path};307;;`;
  throw err;
});
vi.mock("next/navigation", () => ({ redirect: (path: string) => redirectMock(path) }));

const requireDashboardUserMock = vi.fn();
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: () => requireDashboardUserMock(),
}));

import { requireReconciliationPermission } from "../reconciliation-permission";

const as = (role: string) => ({ user: { id: "u-1" }, tenantId: "t-1", tenant: {}, roleKeys: [role] }) as unknown as DashboardContext;

beforeEach(() => {
  redirectMock.mockClear();
  requireDashboardUserMock.mockReset();
});

describe("requireReconciliationPermission (#50)", () => {
  it("lets owners and managers in", async () => {
    for (const role of ["owner", "manager"]) {
      requireDashboardUserMock.mockResolvedValue(as(role));
      await expect(requireReconciliationPermission()).resolves.toMatchObject({ roleKeys: [role] });
    }
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it("sends staff and pharmacists to the denial screen", async () => {
    for (const role of ["staff", "pharmacist"]) {
      requireDashboardUserMock.mockResolvedValue(as(role));
      await expect(requireReconciliationPermission()).rejects.toThrow(/NEXT_REDIRECT/);
    }
    expect(redirectMock).toHaveBeenCalledWith("/dashboard/denied?permission=reconciliation%3Amanage");
  });
});
