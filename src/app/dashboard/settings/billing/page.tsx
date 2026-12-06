import { requireBillingPermission } from "../billing-permission";
import { listPlans, listPlanPrices } from "@/server/subscription";
import { getEffectivePlan, getUsage } from "@/server/entitlements";
import { OFFERED_TERMS, DEFAULT_TERM_KEY, billingTerm, termTotal, type OfferedTermKey } from "@/shared/billing-terms";
import { listBranches } from "@/server/branches/service";
import { listProducts } from "@/server/catalog/service";
import { listStaff } from "@/server/auth/staff";
import { listInvoicesForTenant } from "@/server/billing/service";
import { platformPayTo } from "@/server/payments/offline/platform-config";
import { subscribeToPlanAction, submitInvoiceProofAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const TERM_LABEL: Record<OfferedTermKey, string> = {
  quarterly: "Quarterly",
  halfYearly: "Half-yearly",
  annual: "Annual",
};

const selectClass =
  "h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

const dateLabel = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const amountLabel = (n: number) => n.toLocaleString("en");

function UsageBar({ label, used, limit, note }: { label: string; used: number; limit: number; note?: string }) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div>
      <div className="flex items-baseline justify-between mb-1">
        <span className="eyebrow text-muted-foreground">{label}</span>
        <span className="font-display text-lg font-bold text-ink">
          {used}<span className="text-sm text-muted-foreground font-normal"> / {limit}</span>
        </span>
      </div>
      <div className="h-1.5 rounded-full bg-muted overflow-hidden">
        <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
      </div>
      {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{ plan?: string }>;
}) {
  // Set when the visitor arrived from a pricing CTA via /subscribe. It only
  // highlights and scrolls to the plan they chose — raising an invoice stays
  // an explicit click, never a consequence of following a link.
  const { plan: requestedPlanKey } = await searchParams;
  const { tenantId, tenant } = await requireBillingPermission();
  const currency = tenant.currency;
  const [effective, branches, products, staff, invoices, allPlans, prices] =
    await Promise.all([
      getEffectivePlan(tenantId).catch(() => null),
      listBranches(tenantId),
      listProducts(tenantId),
      listStaff(tenantId),
      listInvoicesForTenant(tenantId),
      listPlans(),
      listPlanPrices(currency),
    ]);

  if (!effective) {
    return <EmptyState title="No active plan" description="Contact support to set up billing for this restaurant." />;
  }

  // `plan` is what the tenant is entitled to right now; `subscribedPlan` is what
  // the subscription says. They differ once a trial or paid period has lapsed,
  // when the Free plan's limits apply (see entitlements.getEffectivePlan).
  const { plan, subscribedPlan, subscription, lapsed } = effective;
  const orders = await getUsage(tenantId, "orders");
  const activeStaff = staff.filter((m) => m.status === "active").length;

  const outstandingInvoice = invoices.find((inv) => inv.status === "open" || inv.status === "pending_verification");
  const outstandingPlan = outstandingInvoice ? allPlans.find((p) => p.id === outstandingInvoice.planId) : null;
  const payTo = platformPayTo();

  const now = new Date();
  const periodEnd = subscription.currentPeriodEnd;
  const termLabel = OFFERED_TERMS.find((t) => t.months === subscription.termMonths);
  const statusLine = lapsed
    ? `Not active — the Free plan's limits apply until you subscribe`
    : subscription.status === "trialing" && subscription.trialEndsAt
      ? `Trial — ends ${dateLabel(subscription.trialEndsAt)}`
      : periodEnd && periodEnd > now
        ? `Paid until ${dateLabel(periodEnd)}${termLabel ? ` · billed ${TERM_LABEL[termLabel.key].toLowerCase()}` : ""}`
        : periodEnd
          ? `Payment overdue since ${dateLabel(periodEnd)}`
          : "Active";
  // Renewal is offered on the current plan once it needs paying for: lapsed,
  // still on trial, overdue, or inside the last 30 days of the paid period.
  const renewable = lapsed || subscription.status !== "active"
    || (periodEnd !== null && periodEnd.getTime() - now.getTime() < 30 * 24 * 60 * 60 * 1000);

  return (
    <>
      <PageHeader eyebrow="Billing" title={subscribedPlan.name} description={statusLine} />

      <Card className="p-5 mb-6 grid grid-cols-2 md:grid-cols-4 gap-6">
        <UsageBar label="Branches" used={branches.length} limit={plan.limits.branches} />
        <UsageBar label="Products" used={products.length} limit={plan.limits.products} />
        <UsageBar label="Staff" used={activeStaff} limit={plan.limits.staff} />
        <UsageBar
          label="Orders this month"
          used={orders.used}
          limit={orders.limit}
          note={orders.state === "grace" || orders.state === "exceeded"
            ? `Over the limit — extra allowance up to ${amountLabel(orders.graceLimit)}`
            : undefined}
        />
      </Card>

      {outstandingInvoice && (
        // Not from a mockup: full accent wash = payment needs action; the current-plan card below uses the quieter /60.
        <Card className="p-5 mb-6 border-primary/30 bg-gradient-to-br from-card from-40% to-accent">
          <div className="flex items-baseline justify-between gap-4 flex-wrap">
            <h2 className="font-display text-lg font-bold text-ink">
              Complete your payment{outstandingPlan ? ` — ${outstandingPlan.name}` : ""}
              {outstandingInvoice.term ? `, ${outstandingInvoice.termMonths} month${outstandingInvoice.termMonths === 1 ? "" : "s"}` : ""}
            </h2>
            <span className="font-display text-xl font-bold">
              {Number(outstandingInvoice.amount).toFixed(2)} <span className="text-sm text-muted-foreground font-normal">{outstandingInvoice.currency}</span>
            </span>
          </div>

          {payTo.length > 0 ? (
            <ul className="text-sm mt-3 space-y-1">
              {payTo.map((p) => (
                <li key={p.label} className="flex gap-2">
                  <span className="text-muted-foreground">{p.label}:</span>
                  <span className="font-mono">{p.detail}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground mt-3">
              Pay-to details aren&apos;t configured yet — contact us to complete this payment.
            </p>
          )}

          {outstandingInvoice.status === "pending_verification" ? (
            <Badge variant="outline" className="mt-4">Reference submitted — awaiting confirmation</Badge>
          ) : (
            <ToastForm
              action={submitInvoiceProofAction.bind(null, outstandingInvoice.id)}
              successMessage="Reference submitted — awaiting confirmation"
              className="grid gap-3 mt-4 max-w-sm"
            >
              <div className="grid gap-1.5">
                <Label htmlFor="reference">Payment reference</Label>
                <Input id="reference" name="reference" placeholder="e.g. InstaPay transaction ID" required />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="screenshotUrl">Screenshot URL (optional)</Label>
                <Input id="screenshotUrl" name="screenshotUrl" placeholder="https://…" />
              </div>
              <div>
                <SubmitButton size="sm">Submit reference</SubmitButton>
              </div>
            </ToastForm>
          )}
        </Card>
      )}

      <h2 className="eyebrow text-primary mb-3">Invoices</h2>
      {invoices.length === 0 ? (
        <EmptyState title="No invoices yet" description="Invoices will appear here once billing starts." />
      ) : (
        <Card className="p-0 overflow-hidden mb-6">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Amount</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Method</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invoices.map((inv) => (
                <TableRow key={inv.id}>
                  <TableCell>{inv.createdAt.toLocaleDateString()}</TableCell>
                  <TableCell className="font-mono">{Number(inv.amount).toFixed(2)} {inv.currency}</TableCell>
                  <TableCell><Badge variant={inv.status === "paid" ? "default" : "outline"}>{inv.status}</Badge></TableCell>
                  <TableCell className="text-muted-foreground">{inv.method ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <h2 className="eyebrow text-primary mb-1">Plans</h2>
      <p className="text-sm text-muted-foreground mb-3">
        Choose a plan and how long to pay for. You get an invoice straight away; pay it and send us the reference to activate.
        Three-month minimum term.
      </p>
      <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-4">
        {allPlans.map((p) => {
          const isCurrent = p.id === subscribedPlan.id;
          const monthly = prices[p.id] === undefined ? null : Number(prices[p.id]);
          const isPaid = Number(p.priceMonthly) > 0;
          const cameForThis = requestedPlanKey === p.key && !isCurrent;
          const canBuy = isPaid && (!isCurrent || renewable);
          return (
            <Card
              key={p.id}
              id={`plan-${p.key}`}
              className={[
                "p-5 scroll-mt-24",
                isCurrent ? "border-primary/30 bg-gradient-to-br from-card from-40% to-accent/60" : "",
                cameForThis ? "ring-2 ring-primary" : "",
              ].filter(Boolean).join(" ")}
            >
              <h3 className="font-display text-lg font-bold text-ink">{p.name}</h3>
              {cameForThis && <p className="mt-1 text-xs text-primary">The plan you chose</p>}
              <p className="font-display text-2xl font-bold mt-1">
                {monthly === null ? "—" : amountLabel(monthly)}{" "}
                <span className="text-sm text-muted-foreground font-normal">{currency}/mo</span>
              </p>
              <ul className="text-sm text-muted-foreground mt-3 space-y-1">
                <li>{p.limits.branches} branches · {p.limits.staff} staff</li>
                <li>{p.limits.products} products</li>
                <li>{p.limits.orders_per_month.toLocaleString()} orders/month</li>
              </ul>
              {isCurrent && <Badge className="mt-4">{lapsed ? "Your plan — not active" : "Current plan"}</Badge>}
              {!canBuy ? null : monthly === null ? (
                <p className="mt-4 text-xs text-muted-foreground">
                  Not priced in {currency} yet — contact us to subscribe.
                </p>
              ) : outstandingInvoice ? (
                <Badge variant="outline" className="mt-4">Payment pending</Badge>
              ) : (
                <ToastForm
                  action={subscribeToPlanAction.bind(null, p.id)}
                  successMessage="Invoice created — see payment details above"
                  className="mt-4 grid gap-2"
                >
                  <Label htmlFor={`term-${p.key}`} className="text-xs">Billing term</Label>
                  <select id={`term-${p.key}`} name="term" defaultValue={DEFAULT_TERM_KEY} className={selectClass}>
                    {OFFERED_TERMS.map((t) => {
                      const term = billingTerm(t.key);
                      return (
                        <option key={t.key} value={t.key}>
                          {TERM_LABEL[t.key]} — {amountLabel(termTotal(monthly, term.months, term.discount))} {currency}
                          {term.discount > 0 ? ` (save ${Math.round(term.discount * 100)}%)` : ""}
                        </option>
                      );
                    })}
                  </select>
                  <div>
                    <SubmitButton variant="outline" size="sm">{isCurrent ? "Renew" : "Subscribe"}</SubmitButton>
                  </div>
                </ToastForm>
              )}
            </Card>
          );
        })}
      </div>
    </>
  );
}
