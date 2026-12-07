import { describe, it, expect } from "vitest";
import { visibleSettingsTabs } from "./tabs";

describe("settings tabs — Theme (#197)", () => {
  it("shows Theme to owners and managers, not staff", () => {
    const theme = "/dashboard/settings/theme";
    expect(visibleSettingsTabs(["owner"]).map((t) => t.href)).toContain(theme);
    expect(visibleSettingsTabs(["manager"]).map((t) => t.href)).toContain(theme);
    expect(visibleSettingsTabs(["staff"]).map((t) => t.href)).not.toContain(theme);
  });

  it("does not change where /dashboard/settings lands for anyone", () => {
    expect(visibleSettingsTabs(["owner"])[0].href).toBe("/dashboard/settings/profile");
    expect(visibleSettingsTabs(["manager"])[0].href).toBe("/dashboard/settings/whatsapp");
  });
});

describe("settings tabs — Pages (#238)", () => {
  it("shows Pages after Theme to owners and managers, not staff", () => {
    const pages = "/dashboard/settings/pages";
    const owner = visibleSettingsTabs(["owner"]).map((t) => t.href);
    expect(owner.indexOf(pages)).toBe(owner.indexOf("/dashboard/settings/theme") + 1);
    expect(visibleSettingsTabs(["manager"]).map((t) => t.href)).toContain(pages);
    expect(visibleSettingsTabs(["staff"]).map((t) => t.href)).not.toContain(pages);
  });
});

describe("settings tabs — Landing pages (#239)", () => {
  it("shows Landing pages last to owners and managers, not staff", () => {
    const landing = "/dashboard/settings/landing";
    expect(visibleSettingsTabs(["owner"]).map((t) => t.href).at(-1)).toBe(landing);
    expect(visibleSettingsTabs(["manager"]).map((t) => t.href)).toContain(landing);
    expect(visibleSettingsTabs(["staff"]).map((t) => t.href)).not.toContain(landing);
  });
});
