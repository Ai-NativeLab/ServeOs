import { currentCustomer } from "@/server/customers/require-customer";
import { getCheckoutPricing } from "@/server/tenancy";
import type { Tenant } from "@/server/tenancy/schema";
import { listBranches } from "@/server/branches/service";
import type { Branch } from "@/server/branches/schema";
import { getBranchOpenState, listSlots, localDateKey } from "@/server/branches/slots";
import { formatSlotLabel } from "@/lib/datetime";
import { listEnabledOfflineMethods } from "@/server/payments/offline/methods";
import { listRxProductIds } from "@/server/catalog/service";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { isMethodConfigValid } from "@/server/payments/offline/validation";
import { isEtaActivated } from "@/server/fiscal/enqueue";
import type { SlotOption } from "./CheckoutForm";

/**
 * Everything the checkout form needs for one store and branch — shared by
 * /checkout and the landing page's one-page checkout (#239), so both offer
 * exactly the same fulfilment, slots, payment methods, prescription and
 * fiscal behaviour. `branch` is null when the store has several branches and
 * none was chosen (no silent fallback).
 */
export async function loadCheckoutContext(tenant: Tenant, branchParam: string | undefined) {
  const caps = getCapabilities(tenant.vertical as VerticalId);
  const [branches, pricing, offlineMethods, me, rxProductIds, fiscalEnabled] = await Promise.all([
    listBranches(tenant.id),
    getCheckoutPricing(tenant.id),
    // #174 last AC: a stored row that fails validation is warned about in
    // settings — it must not also be SERVED to customers here.
    listEnabledOfflineMethods(tenant.id).then((ms) =>
      ms.filter((m) => isMethodConfigValid(m, tenant.country)),
    ),
    // Signed-in customers get their contact details prefilled (P2, C3) —
    // checkout itself stays guest-shaped either way.
    currentCustomer(tenant.id),
    // Server-authoritative Rx set (#185): a cart line saved before the
    // requiresPrescription flag existed must still get the upload field.
    // Capability-gated to mirror placeOrder's requiresRxReview.
    caps.pharmacistReview ? listRxProductIds(tenant.id) : Promise.resolve([]),
    // The tax-receipt email field is an ETA feature: only a tenant that files
    // (EG AND activation `active`) asks for it. A non-EG tenant pays no query.
    tenant.country === "EG" ? isEtaActivated(tenant.id) : false,
  ]);
  // No silent fallback: resolve only an explicit ?branch= or the single branch.
  const branch: Branch | null =
    branches.length === 1 ? branches[0] : (branches.find((b) => b.id === branchParam) ?? null);

  const now = new Date();
  const openState = branch ? getBranchOpenState(branch, tenant.timezone, now) : null;
  const today = localDateKey(now, tenant.timezone);
  const slots: SlotOption[] = branch
    ? listSlots(branch, tenant.timezone, now).map((d) => ({
        iso: d.toISOString(),
        label: formatSlotLabel(d, tenant.timezone),
        day: localDateKey(d, tenant.timezone) === today ? "Today" : "Tomorrow",
      }))
    : [];

  return {
    branches, branch, pricing, me, rxProductIds, fiscalEnabled, slots,
    openNow: Boolean(branch && openState?.open && branch.isActive && branch.acceptingOrders),
    methods: offlineMethods.map((m) => ({
      type: m.type, label: m.label, payToDetail: m.payToDetail, bankName: m.bankName, accountHolder: m.accountHolder,
    })),
  };
}

export type CheckoutContext = Awaited<ReturnType<typeof loadCheckoutContext>>;
