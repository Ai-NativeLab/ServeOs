import { requirePaymentGatewayPermission } from "../../payment-gateway-permission";
import { getDepositPolicy, listPaymentMethodRules } from "@/server/payments/deposits";
import { isFiscalEnabled } from "@/server/fiscal/enqueue";
import { saveDepositPolicyAction, savePaymentMethodRuleAction, removePaymentMethodRuleAction } from "./actions";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const METHOD_LABELS: Record<string, string> = {
  cash: "Cash on delivery / at pickup", card: "Card (online)", wallet: "Mobile wallet (online)",
  instapay: "InstaPay", vodafone_cash: "Vodafone Cash", mobile_wallet: "Mobile wallet transfer", bank: "Bank transfer",
};

/**
 * #232: the store's deposit policy. Owner only (`payments:manage`) — it decides
 * how much of a customer's money is taken before an order is fulfilled.
 */
export default async function DepositSettingsPage() {
  const ctx = await requirePaymentGatewayPermission();
  const [policy, rules, etaActive] = await Promise.all([getDepositPolicy(ctx.tenantId), listPaymentMethodRules(ctx.tenantId), isFiscalEnabled(ctx.tenantId)]);

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Deposits & payment rules"
        description="Ask online customers to pay part of the order up front — online by card or wallet, or by a transfer you verify — and collect the rest on delivery or pickup."
      />

      <Card className="max-w-2xl p-5">
        <ToastForm action={saveDepositPolicyAction} successMessage="Deposit policy saved" className="grid gap-4">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" name="enabled" defaultChecked={policy?.enabled ?? false} />
            Require a deposit on online orders
          </label>

          <div className="grid gap-1.5 max-w-xs">
            <Label htmlFor="percent">Deposit (% of the order total)</Label>
            <Input id="percent" name="percent" type="number" min={1} max={99} step={1} required defaultValue={policy?.percent ?? 20} />
            <p className="text-xs text-muted-foreground">Rounded to whole pounds. Cash on delivery is not offered when a deposit applies.</p>
          </div>

          <div className="grid gap-1.5 max-w-xs">
            <Label htmlFor="minOrderTotal">Only for orders of at least (optional)</Label>
            <Input id="minOrderTotal" name="minOrderTotal" inputMode="decimal" placeholder="Every order" defaultValue={policy?.minOrderTotal ?? ""} />
          </div>

          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium">Applies to</legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="appliesToPickup" defaultChecked={policy?.appliesToPickup ?? true} /> Pickup orders
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="appliesToDelivery" defaultChecked={policy?.appliesToDelivery ?? true} /> Delivery orders
            </label>
          </fieldset>

          <p className="text-xs text-muted-foreground">
            Changes apply to new orders only. Deposits are not taken on POS or WhatsApp orders.
          </p>
          <div><SubmitButton>Save deposit policy</SubmitButton></div>
        </ToastForm>
      </Card>

      <Card className="mt-6 max-w-2xl p-5">
        <h2 className="eyebrow mb-1 text-primary">Payment method fees and discounts</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          Online orders only. A percentage is of the items after other discounts. A discount is taken before VAT; a fee is added after VAT, like the delivery fee, and needs a &ldquo;Payment method fee&rdquo; classification in ETA settings if you file e-receipts.
        </p>
        {etaActive && (
          <p role="note" className="mb-4 rounded-md border border-status-danger-fg/30 bg-status-danger-fg/10 px-3 py-2 text-xs font-medium text-status-danger-fg">
            Your store files ETA e-receipts, so payment-method fees are turned off until a tax adviser confirms how VAT applies to them. Discounts are still allowed.
          </p>
        )}
        {rules.length > 0 && (
          <ul className="mb-4 divide-y divide-border text-sm">
            {rules.map((r) => (
              <li key={r.method} className="flex items-center justify-between gap-3 py-2">
                <span>
                  {METHOD_LABELS[r.method] ?? r.method}: {r.kind === "fee" ? "fee" : "discount"} {r.valueType === "percent" ? `${r.value}%` : r.value.toFixed(2)}
                  {etaActive && r.kind === "fee" && <span className="ml-2 text-xs text-status-danger-fg">not charged while ETA e-receipts are on</span>}
                </span>
                <ConfirmActionButton
                  action={removePaymentMethodRuleAction.bind(null, r.method)}
                  label="Remove" size="sm" variant="ghost"
                  title="Remove this rule?" description="New orders paid this way will have no fee or discount."
                  successMessage="Rule removed"
                />
              </li>
            ))}
          </ul>
        )}
        <ToastForm action={savePaymentMethodRuleAction} successMessage="Payment rule saved" className="flex flex-wrap items-end gap-2">
          <div className="grid gap-1.5">
            <Label htmlFor="rule-method">Method</Label>
            <select id="rule-method" name="method" className="h-9 rounded-md border border-input bg-transparent px-2 text-sm">
              {Object.entries(METHOD_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-kind">Type</Label>
            <select id="rule-kind" name="kind" className="h-9 rounded-md border border-input bg-transparent px-2 text-sm">
              <option value="discount">Discount</option>
              <option value="fee" disabled={etaActive}>Fee{etaActive ? " (off while ETA e-receipts are on)" : ""}</option>
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-value-type">As</Label>
            <select id="rule-value-type" name="valueType" className="h-9 rounded-md border border-input bg-transparent px-2 text-sm">
              <option value="percent">Percent</option>
              <option value="fixed">Fixed amount</option>
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-value">Value</Label>
            <Input id="rule-value" name="value" inputMode="decimal" required className="w-28" />
          </div>
          <SubmitButton>Save rule</SubmitButton>
        </ToastForm>
      </Card>
    </>
  );
}
