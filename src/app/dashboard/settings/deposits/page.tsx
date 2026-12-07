import { requirePaymentGatewayPermission } from "../../payment-gateway-permission";
import { getDepositPolicy } from "@/server/payments/deposits";
import { saveDepositPolicyAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * #232: the store's deposit policy. Owner only (`payments:manage`) — it decides
 * how much of a customer's money is taken before an order is fulfilled.
 */
export default async function DepositSettingsPage() {
  const ctx = await requirePaymentGatewayPermission();
  const policy = await getDepositPolicy(ctx.tenantId);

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
    </>
  );
}
