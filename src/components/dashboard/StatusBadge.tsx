import { orderStatusMeta } from "@/lib/order-status";
import type { OrderStatus, FulfillmentType } from "@/server/ordering/schema";

/** Pass `fulfillmentType` where the row has it, so a shipped order reads "Shipped". */
export function StatusBadge({ status, fulfillmentType }: { status: OrderStatus; fulfillmentType?: FulfillmentType }) {
  const meta = orderStatusMeta(status, undefined, fulfillmentType);
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${meta.badgeClass}`}>
      {meta.label}
    </span>
  );
}
