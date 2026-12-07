import type { OrderListRow } from "@/server/ordering/search";

/**
 * A POS sale is never part of a bulk status change (#227 review): it sits in
 * `pending` forever, and is reversed only through the POS refund and void
 * flows. `bulkTransitionStatus` refuses it as well; this keeps the list from
 * offering what the server would refuse.
 */
export function isBulkSelectable(row: Pick<OrderListRow, "channel">): boolean {
  return row.channel !== "pos";
}

export function bulkSelectableIds(rows: ReadonlyArray<Pick<OrderListRow, "id" | "channel">>): string[] {
  return rows.filter(isBulkSelectable).map((r) => r.id);
}
