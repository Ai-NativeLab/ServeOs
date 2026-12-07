import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMissedCapture, MISSED_DEBOUNCE_MS } from "./missed-capture";

describe("the checkout's capture timer (missed-orders review)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = () => {
    const sent: Array<{ snap: { n: number }; beacon: boolean }> = [];
    const capture = createMissedCapture<{ n: number }>((snap, beacon) => sent.push({ snap, beacon }));
    return { sent, capture };
  };

  it("sends one snapshot after the shopper stops typing", () => {
    const { sent, capture } = setup();
    capture.changed(() => ({ n: 1 }));
    vi.advanceTimersByTime(MISSED_DEBOUNCE_MS - 1);
    capture.changed(() => ({ n: 2 }));
    vi.advanceTimersByTime(MISSED_DEBOUNCE_MS);
    expect(sent).toEqual([{ snap: { n: 2 }, beacon: false }]);
  });

  it("stops the pending snapshot the moment submit starts, and sends nothing on leaving the page while it runs", () => {
    const { sent, capture } = setup();
    capture.changed(() => ({ n: 1 }));
    vi.advanceTimersByTime(MISSED_DEBOUNCE_MS / 2);
    capture.submitStarted();
    vi.advanceTimersByTime(MISSED_DEBOUNCE_MS * 2);
    capture.pageHidden(() => ({ n: 1 }));
    expect(sent).toEqual([]);
  });

  it("never sends again once the order is placed", () => {
    const { sent, capture } = setup();
    capture.submitStarted();
    capture.placed();
    capture.changed(() => ({ n: 1 }));
    capture.pageHidden(() => ({ n: 1 }));
    capture.refused({ n: 1 });
    vi.advanceTimersByTime(MISSED_DEBOUNCE_MS * 2);
    expect(sent).toEqual([]);
  });

  it("resumes after a submit that did not place the order, and does not resend an identical snapshot", () => {
    const { sent, capture } = setup();
    capture.submitStarted();
    capture.submitFailed();
    capture.pageHidden(() => ({ n: 3 }));
    capture.pageHidden(() => ({ n: 3 }));
    expect(sent).toEqual([{ snap: { n: 3 }, beacon: true }]);
  });
});
