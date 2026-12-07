import { requireOrdersPermission } from "../../../orders-permission";
import { getOrder } from "@/server/ordering/service";
import { getBranch } from "@/server/branches/service";
import { getSaleFiscalStatus } from "@/server/fiscal/read-model";
import { recordCustomerPiiView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { buildPrintModel, type PrintModel } from "./print-model";
import { printLocale } from "./print-copy";

/**
 * Gate, load and log for both print pages. `orders:manage` — the same people
 * who can open the order can print it. Printing puts the customer's name,
 * phone and address on paper, so it is logged as the PII view it is, exactly
 * as opening the order detail is.
 */
export async function loadPrintModel(orderId: string): Promise<PrintModel> {
  const ctx = await requireOrdersPermission();
  const { tenantId, tenant } = ctx;
  const order = await getOrder(tenantId, orderId);
  await recordCustomerPiiView(tenantId, orderId, await actionAudit(ctx));
  const [branch, fiscal] = await Promise.all([
    getBranch(tenantId, order.branchId),
    // Null for an order with no fiscal document (every non-EG tenant, and any
    // order ETA has not been sent). The invoice then prints no fiscal block.
    getSaleFiscalStatus(tenantId, orderId),
  ]);
  return buildPrintModel(
    order,
    {
      name: tenant?.name ?? "", branchName: branch.name, branchAddress: branch.address, branchPhone: branch.phone,
      currency: tenant?.currency ?? "EGP", timezone: tenant?.timezone ?? "Africa/Cairo",
    },
    fiscal,
    printLocale(tenant?.defaultLocale),
  );
}
