import { requireFulfillmentPermission } from "../fulfillment-permission";
import { getOrderEmailAlerts } from "@/server/tenancy/settings";
import { saveOrderEmailAlertsAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { Card } from "@/components/ui/card";

export default async function AlertsSettingsPage() {
  const ctx = await requireFulfillmentPermission();
  const emailOn = await getOrderEmailAlerts(ctx.tenantId);

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Order alerts"
        description="How your team hears about a new online order."
      />
      <Card className="p-5 max-w-2xl">
        <ToastForm action={saveOrderEmailAlertsAction} successMessage="Alert settings saved" className="grid gap-4">
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="orderEmailAlerts" value="true" defaultChecked={emailOn} className="mt-0.5 size-4 accent-(--color-primary)" />
            <span>
              Also email the owner and managers about every new online order
              <span className="block text-xs text-muted-foreground">
                Off by default. Emails are not instant: they are sent once a day with the daily batch, so an
                order email can arrive many hours after the order — and on a busy day they can delay other
                emails in that batch, such as purchase orders to suppliers. For an immediate alert, use the
                bell in the top bar: it plays a sound and shows a notification on any dashboard page, and can
                notify a device even when the dashboard is closed. Each person sets that up for themselves.
              </span>
            </span>
          </label>
          <div><SubmitButton>Save</SubmitButton></div>
        </ToastForm>
      </Card>
    </>
  );
}
