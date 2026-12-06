import { describe, it, expect, vi, afterEach } from "vitest";
import { createAfterResponse, afterResponse, useAfterResponseScheduler } from "./after-response";

afterEach(() => { vi.restoreAllMocks(); });

describe("createAfterResponse", () => {
  it("hands the task to the scheduler and returns without running it", async () => {
    const scheduled: (() => Promise<void>)[] = [];
    const run = createAfterResponse((task) => { scheduled.push(task); });
    let ran = false;

    await run("test", async () => { ran = true; });

    expect(ran).toBe(false); // the response is not waiting on it
    expect(scheduled).toHaveLength(1);
    await scheduled[0]();
    expect(ran).toBe(true);
  });

  it("runs the task inline when there is no request to run it after", async () => {
    const run = createAfterResponse(() => { throw new Error("`after` was called outside a request scope"); });
    let ran = false;
    await run("test", async () => { ran = true; });
    expect(ran).toBe(true);
  });

  it("never lets a failing task reject — it is logged instead", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const scheduled: (() => Promise<void>)[] = [];
    const deferred = createAfterResponse((task) => { scheduled.push(task); });
    await deferred("order push", async () => { throw new Error("boom"); });
    await expect(scheduled[0]()).resolves.toBeUndefined();

    const inline = createAfterResponse(() => { throw new Error("no scope"); });
    await expect(inline("order push", async () => { throw new Error("boom"); })).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledTimes(2);
    expect(String(logged.mock.calls[0][0])).toContain("order push");
  });
});

describe("afterResponse", () => {
  it("outside a Next request (tests, scripts) runs the task before returning", async () => {
    let ran = false;
    await afterResponse("test", async () => { ran = true; });
    expect(ran).toBe(true);
  });

  it("uses an installed scheduler until it is released", async () => {
    const scheduled: (() => Promise<void>)[] = [];
    const release = useAfterResponseScheduler((task) => { scheduled.push(task); });
    let ran = 0;
    await afterResponse("test", async () => { ran++; });
    expect(ran).toBe(0);
    expect(scheduled).toHaveLength(1);
    release();
    await afterResponse("test", async () => { ran++; });
    expect(ran).toBe(1);
  });
});
