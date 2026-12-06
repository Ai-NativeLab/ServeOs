import type { I18n, MessageKey } from "@/lib/i18n";
import type { Order } from "@/server/ordering/schema";

/**
 * The order page's payment line: the method the customer actually chose and
 * where the payment stands, in their language.
 *
 * It used to print "Cash · {paymentStatus}" for every order, so someone who
 * had just sent an InstaPay transfer was told they were paying cash.
 */
export function orderPaymentLine(i18n: Pick<I18n, "t">, order: Pick<Order, "paymentMethod" | "paymentStatus">): string {
  return i18n.t("order.paymentLine", {
    method: i18n.t(`paymentMethod.${order.paymentMethod}` as MessageKey),
    status: i18n.t(`paymentStatus.${order.paymentStatus}` as MessageKey),
  });
}
