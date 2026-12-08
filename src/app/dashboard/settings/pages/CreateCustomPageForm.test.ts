import { describe, it, expect } from "vitest";
import { slugFromTitle } from "./CreateCustomPageForm";
import { isValidCustomSlug } from "@/server/pages";

describe("slugFromTitle", () => {
  it("suggests a valid address from an English title", () => {
    expect(slugFromTitle("Our Story & Values!")).toBe("our-story-values");
    expect(isValidCustomSlug(slugFromTitle("Our Story & Values!"))).toBe(true);
    expect(slugFromTitle("  Café crème  ")).toBe("cafe-creme");
    expect(slugFromTitle("x".repeat(60))).toHaveLength(48);
  });
});
