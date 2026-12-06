import { describe, it, expect } from "vitest";
import { createChime } from "./alert-sound";

function fakeContext(initial: "suspended" | "running", opts: { resumable?: boolean } = {}) {
  const started: number[] = [];
  const ctx = {
    state: initial as string,
    currentTime: 10,
    destination: {},
    async resume() { if (opts.resumable !== false) ctx.state = "running"; },
    createOscillator() {
      return {
        type: "", frequency: { setValueAtTime() {} }, connect() {},
        start(t: number) { started.push(t); }, stop() {},
      };
    },
    createGain() {
      return {
        gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    },
  };
  return { ctx, started };
}

describe("createChime", () => {
  it("schedules a two-note chime on a running context", async () => {
    const { ctx, started } = fakeContext("running");
    expect(await createChime(() => ctx).play()).toBe(true);
    expect(started).toHaveLength(2);
    expect(started[1]).toBeGreaterThan(started[0]);
  });

  it("stays silent, without throwing, while the browser still has audio locked", async () => {
    const { ctx, started } = fakeContext("suspended", { resumable: false });
    expect(await createChime(() => ctx).play()).toBe(false);
    expect(started).toHaveLength(0);
  });

  it("plays once a user gesture has unlocked the context", async () => {
    const { ctx, started } = fakeContext("suspended");
    const chime = createChime(() => ctx);
    await chime.unlock();
    expect(ctx.state).toBe("running");
    expect(await chime.play()).toBe(true);
    expect(started).toHaveLength(2);
  });

  it("reports false where Web Audio does not exist or cannot start", async () => {
    expect(await createChime(() => null).play()).toBe(false);
    expect(await createChime(() => { throw new Error("blocked"); }).play()).toBe(false);
  });
});
