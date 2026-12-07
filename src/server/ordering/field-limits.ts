import {
  ORDER_FIELD_LIMITS, ORDER_LINE_FIELD_LIMITS, ORDER_LIST_LIMITS, truncateText, type OrderLimitedField,
} from "@/lib/order-limits";
import { OrderFieldTooLongError, OrderListTooLongError } from "./errors";

/** The order-level fields `placeOrder` bounds itself. `customerEmail` is not
 *  among them: its ceiling lives with its shape check, and only where it is stored. */
const CHECKED = [
  "customerName", "customerPhone", "notes", "addressText", "paymentReference", "paymentProofUrl",
  "orderDiscountReason",
] as const satisfies readonly OrderLimitedField[];

type Checked = (typeof CHECKED)[number];

/** The free text one line carries, and the limit each is held to. */
const LINE_CHECKED = [
  { key: "note", field: "lineNote" },
  { key: "discountReason", field: "lineDiscountReason" },
] as const;

type LineText = { note?: string; discountReason?: string };
type OrderText = Partial<Record<Checked, string | undefined>> & { lines?: readonly LineText[] };

/**
 * Refuses an order whose free-text exceeds `ORDER_FIELD_LIMITS` — or, on any
 * of its lines, `ORDER_LINE_FIELD_LIMITS` (#177). Pure, and called first thing
 * in `placeOrder` — before any query — so an oversized payload costs nothing
 * and can never reach a row. Lengths are of the trimmed value, which is what
 * gets stored.
 */
export function assertOrderFieldLengths(input: OrderText): void {
  for (const field of CHECKED) {
    const value = input[field];
    if (typeof value !== "string") continue;
    const max = ORDER_FIELD_LIMITS[field];
    if (value.trim().length > max) throw new OrderFieldTooLongError(field, max);
  }
  for (const line of input.lines ?? []) {
    for (const { key, field } of LINE_CHECKED) {
      const value = line?.[key];
      if (typeof value !== "string") continue;
      const max = ORDER_LINE_FIELD_LIMITS[field];
      if (value.trim().length > max) throw new OrderFieldTooLongError(field, max);
    }
  }
}

/**
 * Refuses an order with more lines, or more option ids on one line, than
 * `ORDER_LIST_LIMITS` allows (#177). Pure and first, like the length check: a
 * request must not be able to make `placeOrder` resolve a hundred thousand
 * lines before something else turns it away.
 */
export function assertOrderListSizes(input: { lines: readonly { selectedOptionIds?: readonly unknown[] }[] }): void {
  if (input.lines.length > ORDER_LIST_LIMITS.lines) {
    throw new OrderListTooLongError("lines", ORDER_LIST_LIMITS.lines);
  }
  for (const line of input.lines) {
    if ((line?.selectedOptionIds?.length ?? 0) > ORDER_LIST_LIMITS.selectedOptionIds) {
      throw new OrderListTooLongError("selectedOptionIds", ORDER_LIST_LIMITS.selectedOptionIds);
    }
  }
}

/** One field cut on replay: where it was, the limit, and how long it had been. */
export type ReplayTruncation = { field: string; max: number; length: number };

/**
 * The REPLAY counterpart of `assertOrderFieldLengths`: the same fields, the
 * same limits, but an over-long value is CUT instead of refused (#177).
 *
 * A sale replayed from an offline till already happened — the customer paid
 * and left. Refusing it for the length of a note would leave that sale
 * unrecorded and, because a failed sync event is sticky, freeze every sale
 * queued behind it on that till. So the text is cut to its limit (never
 * through a character — `truncateText`) and the caller is told what was cut,
 * to put on the audit trail: silently storing less than was sent is still its
 * own bug, which is why this returns `truncated` rather than nothing.
 *
 * List sizes (`assertOrderListSizes`) have no replay counterpart on purpose: a
 * line cannot be dropped from a sale that happened, so a replay is simply not
 * held to them.
 *
 * Pure. Returns a copy; `input` is not modified. `length` is of the trimmed
 * original, the same measure the refusal uses.
 */
export function truncateOrderTextForReplay<T extends OrderText>(input: T): { input: T; truncated: ReplayTruncation[] } {
  const truncated: ReplayTruncation[] = [];
  const cut = (value: unknown, max: number, field: string): string | undefined => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (trimmed.length <= max) return undefined;
    truncated.push({ field, max, length: trimmed.length });
    return truncateText(trimmed, max);
  };

  const out: Record<string, unknown> = { ...input };
  for (const field of CHECKED) {
    const shorter = cut(input[field], ORDER_FIELD_LIMITS[field], field);
    if (shorter !== undefined) out[field] = shorter;
  }
  if (input.lines) {
    out.lines = input.lines.map((line, i) => {
      let next = line;
      for (const { key, field } of LINE_CHECKED) {
        const shorter = cut(line?.[key], ORDER_LINE_FIELD_LIMITS[field], `lines[${i}].${key}`);
        if (shorter !== undefined) next = { ...next, [key]: shorter };
      }
      return next;
    });
  }
  return { input: out as T, truncated };
}
