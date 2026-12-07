import { describe, it, expect } from "vitest";
import { VERTICAL_IDS, getCapabilities } from "@/server/verticals";
import { branchScreensRedirect } from "./premises-gate";

describe("branch screens without premises (S1)", () => {
  it("send a store without premises to its shipping settings", () => {
    expect(branchScreensRedirect("online_store")).toBe("/dashboard/settings/shipping");
  });

  it("stay put for every vertical with premises", () => {
    for (const v of VERTICAL_IDS.filter((id) => getCapabilities(id).premises)) {
      expect(branchScreensRedirect(v)).toBeNull();
    }
  });
});
