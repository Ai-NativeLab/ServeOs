import { describe, it, expect } from "vitest";
import { feedsFormInput, feedVendorFromForm } from "./form-input";

describe("feeds form input", () => {
  it("reads each vendor's switch; anything but a ticked box is off", () => {
    const f = new FormData();
    f.set("meta", "on");
    f.set("google", "yes");
    expect(feedsFormInput(f)).toEqual({ meta: true, google: false, tiktok: false });
  });

  it("accepts only a known vendor for a refresh", () => {
    const f = new FormData();
    f.set("vendor", "tiktok");
    expect(feedVendorFromForm(f)).toBe("tiktok");
    f.set("vendor", "snap");
    expect(feedVendorFromForm(f)).toBeNull();
  });
});
