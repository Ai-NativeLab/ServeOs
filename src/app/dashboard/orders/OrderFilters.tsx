import Link from "next/link";
import type { OrderSearchFilters } from "@/server/ordering/search";

const inputCls =
  "w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm text-ink placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

const STATUS_OPTIONS = [
  ["pending", "Pending"], ["confirmed", "Confirmed"], ["preparing", "Preparing"], ["ready", "Ready"],
  ["out_for_delivery", "Out for delivery"], ["completed", "Completed"], ["rejected", "Rejected"], ["cancelled", "Cancelled"],
] as const;
const CHANNEL_OPTIONS = [["web", "Web"], ["pos", "POS"], ["whatsapp", "WhatsApp"]] as const;
const PAYMENT_OPTIONS = [
  ["unpaid", "Unpaid"], ["pending_verification", "Payment unverified"], ["partially_paid", "Partially paid"],
  ["paid", "Paid"], ["partially_refunded", "Partially refunded"], ["refunded", "Refunded"],
] as const;
const METHOD_OPTIONS = [
  ["cash", "Cash"], ["instapay", "InstaPay"], ["vodafone_cash", "Vodafone Cash"], ["mobile_wallet", "Mobile wallet"],
] as const;

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="mb-1 block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

/**
 * The list's filters, as a plain GET form: the filters ARE the query string, so
 * a filtered list is a link that can be shared, paged and exported as it stands.
 * No client JavaScript — it works before hydration and on a slow till tablet.
 */
export function OrderFilters({
  filters, branches, staff,
}: {
  filters: OrderSearchFilters;
  branches: { id: string; name: string }[];
  staff: { id: string; name: string }[];
}) {
  // The quick tabs set several statuses at once; the select can only show one.
  const singleStatus = filters.statuses?.length === 1 ? filters.statuses[0] : "";
  return (
    <form method="get" action="/dashboard/orders" className="rounded-xl border bg-card p-3 space-y-3" aria-label="Filter orders">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="sm:col-span-2">
          <Field label="Search">
            <input name="q" type="search" defaultValue={filters.q ?? ""} placeholder="Customer name, phone or order number" className={inputCls} />
          </Field>
        </div>
        <Field label="From">
          <input name="from" type="date" defaultValue={filters.dateFrom ?? ""} className={inputCls} />
        </Field>
        <Field label="To">
          <input name="to" type="date" defaultValue={filters.dateTo ?? ""} className={inputCls} />
        </Field>
        <Field label="Status">
          <select name="status" defaultValue={singleStatus} className={inputCls}>
            <option value="">Any status</option>
            {STATUS_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Channel">
          <select name="channel" defaultValue={filters.channel ?? ""} className={inputCls}>
            <option value="">Any channel</option>
            {CHANNEL_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Payment status">
          <select name="payment" defaultValue={filters.paymentStatus ?? ""} className={inputCls}>
            <option value="">Any payment status</option>
            {PAYMENT_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Payment method">
          <select name="method" defaultValue={filters.paymentMethod ?? ""} className={inputCls}>
            <option value="">Any method</option>
            {METHOD_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Fulfilment">
          <select name="type" defaultValue={filters.fulfillmentType ?? ""} className={inputCls}>
            <option value="">Pickup or delivery</option>
            <option value="pickup">Pickup</option>
            <option value="delivery">Delivery</option>
          </select>
        </Field>
        {branches.length > 1 && (
          <Field label="Branch">
            <select name="branch" defaultValue={filters.branchId ?? ""} className={inputCls}>
              <option value="">Any branch</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </Field>
        )}
        {staff.length > 0 && (
          <Field label="Assigned to">
            <select name="assignee" defaultValue={filters.assignee ?? ""} className={inputCls}>
              <option value="">Anyone</option>
              <option value="unassigned">Unassigned</option>
              {staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </Field>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="rounded-lg bg-primary px-4 py-1.5 text-sm font-semibold text-primary-foreground">
          Search
        </button>
        <Link href="/dashboard/orders" className="rounded-lg border border-border px-4 py-1.5 text-sm text-ink hover:bg-muted">
          Clear
        </Link>
      </div>
    </form>
  );
}
