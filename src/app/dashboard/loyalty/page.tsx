import Link from "next/link";
import { requireLoyaltyViewPermission } from "../loyalty-permission";
import { getLoyaltyRules, getLoyaltyReport, listWallets } from "@/server/loyalty";
import { can } from "@/server/rbac/authorize";
import { recordFinancialView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { updateLoyaltySettingsAction, adjustLoyaltyBalanceAction } from "./actions";

const inputCls = "h-9 rounded-md border border-input bg-transparent px-3 text-sm";

function monthRange(now: Date, offset: number) {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + 1, 1));
  return { from, to };
}

/**
 * Loyalty and store credit (G13, #251): the liability and the month's
 * movements, the programme settings, goodwill adjustments, and every wallet.
 * Viewing needs `customers:manage`; changing anything needs `loyalty:manage`.
 */
export default async function LoyaltyPage({ searchParams }: { searchParams: Promise<{ q?: string; month?: string }> }) {
  const ctx = await requireLoyaltyViewPermission();
  const { q, month } = await searchParams;
  const offset = month === "previous" ? -1 : 0;
  const range = monthRange(new Date(), offset);
  const canManage = can(ctx.roleKeys, "loyalty:manage");
  const [rules, report, wallets] = await Promise.all([
    getLoyaltyRules(ctx.tenantId),
    getLoyaltyReport(ctx.tenantId, range),
    listWallets(ctx.tenantId, { search: q }),
  ]);
  // Outstanding balances are a liability figure — log that it was viewed.
  await recordFinancialView(ctx.tenantId, await actionAudit(ctx));
  const cur = ctx.tenant.currency;
  const m = (n: number) => `${n.toFixed(2)} ${cur}`;
  const p = report.period;

  return (
    <>
      <PageHeader
        eyebrow="People"
        title="Loyalty and store credit"
        description="Points customers earn on completed orders, store credit from refunds and goodwill, and what you owe in both."
        action={<Link href="/dashboard/customers" className="text-sm font-medium text-primary hover:underline">Customers →</Link>}
      />

      <div className="mb-6 grid gap-3 md:grid-cols-3" data-testid="loyalty-liability">
        <Card className="p-4"><div className="text-xs text-muted-foreground">Outstanding store credit</div><div className="mt-1 font-mono text-xl text-ink">{m(report.outstandingCredit)}</div></Card>
        <Card className="p-4"><div className="text-xs text-muted-foreground">Outstanding points</div><div className="mt-1 font-mono text-xl text-ink">{report.outstandingPoints}</div></Card>
        <Card className="p-4"><div className="text-xs text-muted-foreground">Points liability at today&apos;s value</div><div className="mt-1 font-mono text-xl text-ink">{m(report.outstandingPointsValue)}</div></Card>
      </div>
      {report.negativeWallets > 0 && (
        <Card className="mb-6 p-4" data-testid="loyalty-negative">
          <div className="text-xs text-muted-foreground">Owed by customers — not netted against the liability above</div>
          <div className="mt-1 text-sm text-ink">
            {report.negativeWallets} {report.negativeWallets === 1 ? "balance is" : "balances are"} below zero:
            {" "}<span className="font-mono">{m(report.negativeCredit)}</span> store credit and <span className="font-mono">{report.negativePoints}</span> points.
            A till sale replayed beyond its hold, or a refund taking back points already spent, can leave a balance below zero.
          </div>
        </Card>
      )}

      <Card className="mb-6 p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="eyebrow text-primary">{offset === 0 ? "This month" : "Last month"}</h2>
          <Link href={offset === 0 ? "?month=previous" : "?"} className="text-xs text-primary hover:underline">{offset === 0 ? "Last month" : "This month"}</Link>
        </div>
        <div className="grid gap-x-6 gap-y-1 text-sm md:grid-cols-2">
          {[
            ["Credit issued (refunds)", m(p.creditIssued)], ["Credit redeemed", m(p.creditRedeemed)],
            ["Credit given back (cancels, refunds)", m(p.creditReturned)], ["Credit adjusted", m(p.creditAdjusted)],
            ["Points earned", String(p.pointsEarned)], ["Points redeemed", `${p.pointsRedeemed} (${m(p.pointsRedeemedValue)})`],
            ["Points given back", String(p.pointsReturned)], ["Points reversed (refunds, cancels)", String(p.pointsReversed)],
            ["Points expired", String(p.pointsExpired)], ["Points adjusted", String(p.pointsAdjusted)],
          ].map(([label, value]) => (
            <div key={label} className="flex justify-between"><span className="text-muted-foreground">{label}</span><span className="font-mono text-ink">{value}</span></div>
          ))}
        </div>
      </Card>

      {canManage && (
        <div className="mb-6 grid gap-6 lg:grid-cols-2">
          <Card className="p-4">
            <h2 className="eyebrow mb-3 text-primary">Programme</h2>
            <ToastForm action={updateLoyaltySettingsAction} successMessage="Loyalty settings saved" className="grid gap-2 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" name="creditEnabled" defaultChecked={rules.creditEnabled} /> Store credit (refunds can go to credit; customers spend it online and at the till)</label>
              <label className="flex items-center gap-2"><input type="checkbox" name="pointsEnabled" defaultChecked={rules.pointsEnabled} /> Points</label>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1">Points per step<input name="earnPoints" type="number" min={1} defaultValue={rules.earnPoints} className={inputCls} /></label>
                <label className="grid gap-1">Spend per step ({cur})<input name="earnPerAmount" inputMode="decimal" defaultValue={rules.earnPerAmount} className={inputCls} /></label>
                <label className="grid gap-1">Value of one point ({cur})<input name="pointValue" inputMode="decimal" defaultValue={rules.pointValue} className={inputCls} /></label>
                <label className="grid gap-1">Minimum points to redeem<input name="minRedeemPoints" type="number" min={1} defaultValue={rules.minRedeemPoints} className={inputCls} /></label>
                <label className="grid gap-1">Points may pay up to (% of an order)<input name="maxRedeemPercent" type="number" min={1} max={100} defaultValue={rules.maxRedeemPercent} className={inputCls} /></label>
                <label className="grid gap-1">Points expire after (months)<input name="expiryMonths" type="number" min={1} max={60} defaultValue={rules.expiryMonths} className={inputCls} /></label>
              </div>
              <p className="text-xs text-muted-foreground">
                Points are earned on what the customer paid after discounts (VAT included, delivery excluded) when an order completes,
                and are paid out as a tender — the receipt&apos;s amounts and VAT do not change. Store credit never expires.
              </p>
              <fieldset className="grid gap-2 rounded-lg border border-border p-3">
                <legend className="px-1 text-xs font-medium text-muted-foreground">Spending at the till</legend>
                <label className="flex items-center gap-2"><input type="checkbox" name="tillSpendEnabled" defaultChecked={rules.tillSpendEnabled} /> Customers may pay with credit or points at the till</label>
                <label className="grid gap-1">
                  Most a till may take from a balance per sale without a code ({cur})
                  <input name="tillSpendLimit" inputMode="decimal" defaultValue={rules.tillSpendLimit} className={inputCls} />
                </label>
                <p className="text-xs text-muted-foreground">
                  With a WhatsApp number linked for one-time codes, the customer receives a code to give the cashier and this limit does not apply.
                  Without one, the cashier confirms the customer&apos;s name (shown as first name and last initial) and the limit applies.
                </p>
              </fieldset>
              <SubmitButton size="sm">Save</SubmitButton>
            </ToastForm>
          </Card>

          <Card className="p-4">
            <h2 className="eyebrow mb-3 text-primary">Adjust a balance</h2>
            <ToastForm action={adjustLoyaltyBalanceAction} successMessage="Balance adjusted" className="grid gap-2 text-sm">
              <label className="grid gap-1">Customer phone<input name="phone" type="tel" required className={inputCls} /></label>
              <div className="grid grid-cols-3 gap-2">
                <select name="direction" className={inputCls} defaultValue="add"><option value="add">Add</option><option value="deduct">Deduct</option></select>
                <input name="amount" inputMode="decimal" required placeholder="Amount" className={inputCls} />
                <select name="currency" className={inputCls} defaultValue="credit"><option value="credit">Store credit</option><option value="points">Points</option></select>
              </div>
              <label className="grid gap-1">Reason (recorded in the audit log)<input name="reason" required className={inputCls} /></label>
              <SubmitButton size="sm">Adjust</SubmitButton>
            </ToastForm>
          </Card>
        </div>
      )}

      <Card className="p-4">
        <form className="mb-3 flex gap-2" method="get">
          <input name="q" defaultValue={q ?? ""} placeholder="Search by phone" className={`${inputCls} flex-1`} />
          <button className="h-9 rounded-md border border-border px-3 text-sm">Search</button>
        </form>
        {wallets.length === 0 ? (
          <EmptyState title="No balances yet" description="Wallets appear when a customer earns points or receives store credit." />
        ) : (
          <Table>
            <TableHeader><TableRow><TableHead>Phone</TableHead><TableHead className="text-right">Store credit</TableHead><TableHead className="text-right">Points</TableHead><TableHead /></TableRow></TableHeader>
            <TableBody>
              {wallets.map((w) => (
                <TableRow key={w.walletId}>
                  <TableCell className="font-mono">{w.phone}</TableCell>
                  <TableCell className="text-right font-mono">{w.credit.toFixed(2)}</TableCell>
                  <TableCell className="text-right font-mono">{w.points}</TableCell>
                  <TableCell className="text-right"><Link href={`/dashboard/loyalty/${w.walletId}`} className="text-sm text-primary hover:underline">Ledger</Link></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </>
  );
}
