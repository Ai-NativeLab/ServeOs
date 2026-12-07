import { describe, it, expect } from "vitest";
import { isExitIntent, mayShow, triggerFor } from "./exit-offer";

describe("exit or idle offer triggers (conversion spec §5)", () => {
  it("exit intent is the pointer leaving through the top of the window", () => {
    expect(isExitIntent({ clientY: -2, relatedTarget: null })).toBe(true);
    expect(isExitIntent({ clientY: 0, relatedTarget: null })).toBe(true);
    expect(isExitIntent({ clientY: 300, relatedTarget: null })).toBe(false);
    expect(isExitIntent({ clientY: -2, relatedTarget: {} })).toBe(false);
  });

  it("phones use inactivity, desktops exit intent", () => {
    expect(triggerFor({ coarsePointer: true, hoverNone: true })).toBe("idle");
    expect(triggerFor({ coarsePointer: false, hoverNone: false })).toBe("exit_intent");
  });

  it("shows once per session, and only when the store turned it on", () => {
    expect(mayShow({ enabled: false, alreadyShown: false })).toBe(false);
    expect(mayShow({ enabled: true, alreadyShown: true })).toBe(false);
    expect(mayShow({ enabled: true, alreadyShown: false })).toBe(true);
  });
});
