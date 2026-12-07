import { describe, it, expect } from "vitest";
import { visibleSettingsTabs } from "./tabs";

describe("settings tabs", () => {
  it("shows Product feeds to owners and managers only", () => {
    const has = (roles: Parameters<typeof visibleSettingsTabs>[0]) =>
      visibleSettingsTabs(roles).some((t) => t.href === "/dashboard/settings/feeds");
    expect(has(["owner"])).toBe(true);
    expect(has(["manager"])).toBe(true);
    expect(has(["staff"])).toBe(false);
  });
});
