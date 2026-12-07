import { describe, it, expect } from "vitest";
import { trackingFormInput } from "./form-input";

describe("trackingFormInput", () => {
  it("reads every field, treats unchecked boxes as false and defaults the trigger to placed", () => {
    const fd = new FormData();
    fd.set("metaPixelId", "123456789012345");
    fd.set("metaCapiToken", "");
    fd.set("removeTiktokEventsToken", "on");
    expect(trackingFormInput(fd)).toMatchObject({
      metaPixelId: "123456789012345", metaCapiToken: "", removeMetaCapiToken: false,
      removeTiktokEventsToken: true, purchaseTrigger: "placed",
    });
    fd.set("purchaseTrigger", "completed");
    expect(trackingFormInput(fd).purchaseTrigger).toBe("completed");
  });
});
