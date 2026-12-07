import { describe, it, expect } from "vitest";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";

describe("loyalty:manage (G13)", () => {
  it("is held by owner and manager only", () => {
    expect(ROLE_PERMISSIONS.owner).toContain("loyalty:manage");
    expect(ROLE_PERMISSIONS.manager).toContain("loyalty:manage");
    expect(ROLE_PERMISSIONS.staff).not.toContain("loyalty:manage");
    expect(ROLE_PERMISSIONS.pharmacist).not.toContain("loyalty:manage");
  });
});
