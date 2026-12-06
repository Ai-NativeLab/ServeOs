import { ORDER_FIELD_LIMITS, type OrderLimitedField } from "@/lib/order-limits";
import { OrderFieldTooLongError } from "./errors";

/** The fields `placeOrder` bounds itself. `customerEmail` is not among them:
 *  its ceiling lives with its shape check, and only where it is stored. */
const CHECKED = [
  "customerName", "customerPhone", "notes", "addressText", "paymentReference", "paymentProofUrl",
] as const satisfies readonly OrderLimitedField[];

type Checked = (typeof CHECKED)[number];

/**
 * Refuses an order whose free-text exceeds `ORDER_FIELD_LIMITS` (#177). Pure,
 * and called first thing in `placeOrder` — before any query — so an oversized
 * payload costs nothing and can never reach a row. Lengths are of the trimmed
 * value, which is what gets stored.
 */
export function assertOrderFieldLengths(input: Partial<Record<Checked, string | undefined>>): void {
  for (const field of CHECKED) {
    const value = input[field];
    if (typeof value !== "string") continue;
    const max = ORDER_FIELD_LIMITS[field];
    if (value.trim().length > max) throw new OrderFieldTooLongError(field, max);
  }
}
