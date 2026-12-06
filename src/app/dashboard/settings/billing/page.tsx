import { requireBillingPermission } from "../billing-permission";
import { getEffectivePlan, getUsage } from "@/server/entitlements";
import { listPlanOffers } from "@/server/billing/offers";
import type { PlanQuote } from "@/server/billing/service";
import { getUpgradeRequest } from "@/server/tenancy/settings";
import { OFFERED_TERMS, DEFAULT_TERM_KEY, billingTerm, type OfferedTermKey } from "@/shared/billing-terms";
import { listBranches } from "@/server/branches/service";
import { listProducts } from "@/server/catalog/service";
import { listStaff } from "@/server/auth/staff";
import { listInvoicesForTenant } from "@/server/billing/service";
import { platformPayTo } from "@/server/payments/offline/platform-config";
import { cancelInvoiceAction, requestPlanAction, subscribeToPlanAction, submitInvoiceProofAction } from "./actions";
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
const amountLabel = (n: number | string) => Number(n).toLocaleString("en", { maximumFractionDigits: 2 });

/** What choosing this plan does, in a sentence — the part of a quote a figure alone cannot say. */
function quoteNote(quote: PlanQuote, currentPlanName: string): string | null {
  if (quote.kind === "upgrade") {
    return Number(quote.credit) > 0
      ? `Starts as soon as your payment is confirmed. The price includes a credit of ${amountLabel(quote.credit)} ${quote.currency} for the unused time on ${currentPlanName}.`
      : "Starts as soon as your payment is confirmed.";
  }
  if (quote.kind === "downgrade") {
    return `Takes effect on ${dateLabel(quote.startsAt)}, when the period you have paid for ends. You keep ${currentPlanName} until then; there is no refund for the current period.`;
  }
  if (quote.kind === "renewal") return `Added to your current period, from ${dateLabel(quote.startsAt)}.`;
  return null;
}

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
  const { tenantId } = await requireBillingPermission();
  const [effective, branches, products, staff, invoices, upgradeRequest] =
    await Promise.all([
      getEffectivePlan(tenantId).catch(() => null),
      listBranches(tenantId),
      listProducts(tenantId),
      listStaff(tenantId),
      listInvoicesForTenant(tenantId),
      getUpgradeRequest(tenantId),
    ]);

  if (!effective) {
    return <EmptyState title="No active plan" description="Contact support to set up billing for this restaurant." />;
  }

  // `plan` is what the tenant is entitled to right now; `subscribedPlan` is what
  // the subscription says. They differ once a trial or paid period has lapsed,
  // when the Free plan's limits apply (see entitlements.getEffectivePlan).
  const { plan, subscribedPlan, subscription, lapsed, paymentPending } = effective;
  const [orders, offers] = await Promise.all([getUsage(tenantId, "orders"), listPlanOffers(tenantId)]);
  const activeStaff = staff.filter((m) => m.status === "active").length;

  const planName = (id: string | null) => offers.find((o) => o.plan.id === id)?.plan.name ?? null;
  const outstandingInvoice = invoices.find((inv) => inv.status === "open" || inv.status === "pending_verification");
  const outstandingPlanName = outstandingInvoice ? planName(outstandingInvoice.planId) : null;
  const payTo = platformPayTo();

  const now = new Date();
  const periodEnd = subscription.currentPeriodEnd;
  const termLabel = OFFERED_TERMS.find((t) => t.months === subscription.termMonths);
  const statusLine = lapsed
    ? `Not active — the Free plan's limits apply until you subscribe`
    : paymentPending
      ? "Payment being verified — your plan is kept while we check it"
      : subscription.status === "trialing" && subscription.trialEndsAt
        ? `Trial — ends ${dateLabel(subscription.trialEndsAt)}`
        : periodEnd && periodEnd > now
          ? `Paid until ${dateLabel(periodEnd)}${termLabel ? ` · billed ${TERM_LABEL[termLabel.key].toLowerCase()}` : ""}`
          : periodEnd
            ? `Payment overdue since ${dateLabel(periodEnd)}`
            : "Active";
  const scheduledPlanName = planName(subscription.pendingPlanId);
  // Renewal is offered on the current plan once it needs paying for: lapsed,
  // still on trial, overdue, or inside the last 30 days of the paid period.
  const renewable = lapsed || subscription.status !== "active"
    || (periodEnd !== null && periodEnd.getTime() - now.getTime() < 30 * 24 * 60 * 60 * 1000);

  return (
    <>
      <PageHeader eyebrow="Billing" title={subscribedPlan.name} description={statusLine} />

      {scheduledPlanName && periodEnd && (
        <Card className="p-4 mb-6 text-sm">
          <span className="font-semibold text-ink">Changing to {scheduledPlanName} on {dateLabel(periodEnd)}.</span>{" "}
          <span className="text-muted-foreground">
            It is paid for and starts when your current period ends. Until then you can still upgrade.
          </span>
        </Card>
      )}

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
              Complete your payment{outstandingPlanName ? ` — ${outstandingPlanName}` : ""}
              {outstandingInvoice.term ? `, ${outstandingInvoice.termMonths} month${outstandingInvoice.termMonths === 1 ? "" : "s"}` : ""}
            </h2>
            <span className="font-display text-xl font-bold">
              {Number(outstandingInvoice.amount).toFixed(2)} <span className="text-sm text-muted-foreground font-normal">{outstandingInvoice.currency}</span>
            </span>
          </div>

          {Number(outstandingInvoice.credit) > 0 && (
            // The invoice shows its own arithmetic: full price, credit, what is left to pay.
            <dl className="mt-3 grid max-w-sm grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Plan price</dt>
              <dd className="text-right font-mono">{(Number(outstandingInvoice.amount) + Number(outstandingInvoice.credit)).toFixed(2)}</dd>
              <dt className="text-muted-foreground">Credit for unused time on your current plan</dt>
              <dd className="text-right font-mono">−{Number(outstandingInvoice.credit).toFixed(2)}</dd>
              <dt className="font-semibold text-ink">To pay</dt>
              <dd className="text-right font-mono font-semibold">{Number(outstandingInvoice.amount).toFixed(2)} {outstandingInvoice.currency}</dd>
            </dl>
          )}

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

          {outstandingInvoice.status === "open" && (
            <ToastForm
              action={cancelInvoiceAction.bind(null, outstandingInvoice.id)}
              successMessage="Invoice canceled — choose a plan below"
              className="mt-4 border-t border-border pt-3"
            >
              <p className="text-xs text-muted-foreground mb-2">
                Chose the wrong plan or term? Cancel this invoice and pick again. Don&apos;t cancel if you have already paid it.
              </p>
              <SubmitButton variant="ghost" size="sm">Cancel this invoice</SubmitButton>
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
                <TableHead>Credit</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Method</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invoices.map((inv) => (
                <TableRow key={inv.id}>
                  <TableCell>{inv.createdAt.toLocaleDateString()}</TableCell>
                  <TableCell className="font-mono">{Number(inv.amount).toFixed(2)} {inv.currency}</TableCell>
                  <TableCell className="font-mono text-muted-foreground">{Number(inv.credit) > 0 ? `−${Number(inv.credit).toFixed(2)}` : "—"}</TableCell>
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
        Three-month minimum term. To move to the Free plan, simply don&apos;t renew: your plan runs until the date you have paid to.
      </p>
      <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-4">
        {offers.map((offer) => {
          const p = offer.plan;
          const isCurrent = p.id === subscribedPlan.id;
          const cameForThis = requestedPlanKey === p.key && !isCurrent;
          const requested = upgradeRequest?.planKey === p.key;
          // The current plan is only for sale again once it needs paying for.
          const canAct = offer.kind !== "free" && (!isCurrent || renewable);
          const defaultQuote = offer.kind === "buy" ? offer.quotes.find((q) => q.term === DEFAULT_TERM_KEY) ?? offer.quotes[0] : null;
          const note = defaultQuote ? quoteNote(defaultQuote, subscribedPlan.name) : null;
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
                {offer.kind === "free" ? "Free" : offer.kind === "buy" ? (
                  <>{amountLabel(offer.monthly)} <span className="text-sm text-muted-foreground font-normal">{offer.currency}/mo</span></>
                ) : (
                  // A provisional or missing price is never printed as if it were the price.
                  <span className="text-base text-muted-foreground font-normal">Price on request</span>
                )}
              </p>
              <ul className="text-sm text-muted-foreground mt-3 space-y-1">
                <li>{p.limits.branches} branches · {p.limits.staff} staff</li>
                <li>{p.limits.products} products</li>
                <li>{p.limits.orders_per_month.toLocaleString()} orders/month</li>
              </ul>
              {isCurrent && <Badge className="mt-4">{lapsed ? "Your plan — not active" : "Current plan"}</Badge>}

              {!canAct ? null : offer.kind === "blocked" ? (
                <p className="mt-4 text-xs text-muted-foreground">{offer.reason}</p>
              ) : offer.kind === "request" || offer.kind === "unpriced" ? (
                requested ? (
                  <Badge variant="outline" className="mt-4">
                    Requested {new Date(upgradeRequest!.requestedAt).toLocaleDateString()} — we&apos;ll be in touch
                  </Badge>
                ) : (
                  <ToastForm
                    action={requestPlanAction.bind(null, p.key)}
                    successMessage="Request sent — we'll be in touch"
                    className="mt-4 grid gap-2"
                  >
                    <p className="text-xs text-muted-foreground">
                      Pricing in {offer.currency} is being finalised, so this plan can&apos;t be bought here yet. Ask for it and our team will set it up with you.
                    </p>
                    <div><SubmitButton variant="outline" size="sm">Request this plan</SubmitButton></div>
                  </ToastForm>
                )
              ) : offer.kind !== "buy" ? null : outstandingInvoice ? (
                <Badge variant="outline" className="mt-4">Payment pending</Badge>
              ) : (
                <ToastForm
                  action={subscribeToPlanAction.bind(null, p.id)}
                  successMessage="Invoice created — see payment details above"
                  className="mt-4 grid gap-2"
                >
                  <Label htmlFor={`term-${p.key}`} className="text-xs">Billing term</Label>
                  <select id={`term-${p.key}`} name="term" defaultValue={DEFAULT_TERM_KEY} className={selectClass}>
                    {offer.quotes.map((q) => {
                      const term = billingTerm(q.term);
                      return (
                        <option key={q.term} value={q.term}>
                          {TERM_LABEL[q.term as OfferedTermKey]} — {amountLabel(q.amount)} {q.currency}
                          {term.discountBps > 0 ? ` (save ${term.discountBps / 100}%)` : ""}
                          {Number(q.credit) > 0 ? `, after ${amountLabel(q.credit)} credit` : ""}
                        </option>
                      );
                    })}
                  </select>
                  {note && <p className="text-xs text-muted-foreground">{note}</p>}
                  <div>
                    <SubmitButton variant="outline" size="sm">
                      {defaultQuote?.kind === "renewal" ? "Renew" : defaultQuote?.kind === "downgrade" ? "Switch at period end" : defaultQuote?.kind === "upgrade" ? "Upgrade" : "Subscribe"}
                    </SubmitButton>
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
