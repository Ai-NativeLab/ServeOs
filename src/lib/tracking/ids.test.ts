import { describe, it, expect } from "vitest";
import { validTrackingId, sanitizePublicTrackingConfig } from "./ids";

describe("validTrackingId", () => {
  it("accepts each vendor's documented id shape", () => {
    expect(validTrackingId("meta", "123456789012345")).toBe(true);
    expect(validTrackingId("tiktok", "CABCDEFGHIJ1234567890")).toBe(true);
    expect(validTrackingId("snap", "6abc82ca-4a3a-4391-98ba-0317a8471234")).toBe(true);
    expect(validTrackingId("ga4", "G-AB12CD34EF")).toBe(true);
  });

  it("refuses anything that could break out of a URL or a script", () => {
    for (const bad of ["123'); alert(1);//", "12345678901</script>", "", " 123456789012345", "1234567890123456789012"]) {
      expect(validTrackingId("meta", bad)).toBe(false);
    }
    expect(validTrackingId("tiktok", "cabc&lib=evil1234567")).toBe(false);
    expect(validTrackingId("snap", "6abc82ca-4a3a-4391-98ba-0317a847123")).toBe(false);
    expect(validTrackingId("ga4", "GTM-AB12CD3")).toBe(false);
  });
});

describe("sanitizePublicTrackingConfig", () => {
  it("drops an invalid id rather than passing it to the browser", () => {
    expect(sanitizePublicTrackingConfig({
      metaPixelId: "123456789012345", tiktokPixelId: "<script>", snapPixelId: null,
      ga4MeasurementId: "G-ABCD1234",
    })).toEqual({
      metaPixelId: "123456789012345", tiktokPixelId: null, snapPixelId: null,
      ga4MeasurementId: "G-ABCD1234",
    });
  });

  it("passes no Tag Manager container id to the browser, even if one is smuggled in", () => {
    const smuggled = { metaPixelId: null, tiktokPixelId: null, snapPixelId: null, ga4MeasurementId: null, gtmContainerId: "GTM-AB12CD3" };
    expect(sanitizePublicTrackingConfig(smuggled)).not.toHaveProperty("gtmContainerId");
  });
});
