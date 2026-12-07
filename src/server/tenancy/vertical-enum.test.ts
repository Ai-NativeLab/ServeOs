import { describe, it, expect } from "vitest";
import { vertical } from "./schema";
import { VERTICAL_IDS } from "@/server/verticals";

describe("vertical enum", () => {
  it("the Postgres enum carries exactly the registered verticals", () => {
    expect([...vertical.enumValues]).toEqual([...VERTICAL_IDS]);
  });
});
