import { describe, it, expect } from "vitest";
import { areaKey } from "./areas";

describe("areaKey", () => {
  it("ignores case and spacing", () => {
    expect(areaKey("  New   Cairo ")).toBe(areaKey("new cairo"));
  });

  it("treats taa marbuta and haa as one letter", () => {
    expect(areaKey("الجيزة")).toBe(areaKey("الجيزه"));
  });

  it("treats every alef form as plain alef", () => {
    expect(areaKey("أسيوط")).toBe(areaKey("اسيوط"));
    expect(areaKey("إسكندرية")).toBe(areaKey("اسكندرية"));
    expect(areaKey("آل")).toBe(areaKey("ال"));
  });

  it("treats alef maqsura and yaa as one letter", () => {
    expect(areaKey("الوادى الجديد")).toBe(areaKey("الوادي الجديد"));
    expect(areaKey("بنى سويف")).toBe(areaKey("بني سويف"));
  });

  it("ignores diacritics and tatweel", () => {
    expect(areaKey("القَاهِرَة")).toBe(areaKey("القاهرة"));
    expect(areaKey("القـاهرة")).toBe(areaKey("القاهرة"));
  });

  it("keeps different places different, and Arabic and English names distinct", () => {
    expect(areaKey("الجيزة")).not.toBe(areaKey("القاهرة"));
    expect(areaKey("Giza")).not.toBe(areaKey("الجيزة"));
  });
});
