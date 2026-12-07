import { requireCustomersPermission } from "../../customers-permission";
import { listBlockedPhones, BLOCK_NOTE_MAX } from "@/server/risk";
import { getTenantById } from "@/server/tenancy";
import { formatDayTime } from "@/lib/datetime";
import { blockPhoneAction, unblockPhoneAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Settings → Order protection (G6, #236): blocked numbers. customers:manage. */
export default async function OrderProtectionPage() {
  const ctx = await requireCustomersPermission();
  const [blocked, tenant] = await Promise.all([listBlockedPhones(ctx.tenantId), getTenantById(ctx.tenantId)]);
  const tz = tenant?.timezone ?? "Africa/Cairo";

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Order protection"
        description="Rules that stop fake and refused orders on your storefront and WhatsApp. They never apply to POS sales or to orders your staff place."
      />
      <Card className="p-4 mb-4 max-w-3xl" data-testid="blocked-numbers">
        <h2 className="eyebrow text-primary mb-1">Blocked numbers</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Orders from a blocked number are not placed. The shopper is told the store could not place the order and to contact you,
          and the attempt appears in Missed orders as &ldquo;Blocked number&rdquo;.
        </p>
        <ToastForm action={blockPhoneAction} successMessage="Number blocked" className="flex flex-wrap items-end gap-2 mb-4">
          <div className="grid gap-1.5">
            <Label htmlFor="block-phone">Mobile number</Label>
            <Input id="block-phone" name="phone" inputMode="tel" required className="w-48" />
          </div>
          <div className="grid gap-1.5 grow">
            <Label htmlFor="block-note">Note (optional)</Label>
            <Input id="block-note" name="note" maxLength={BLOCK_NOTE_MAX} />
          </div>
          <SubmitButton size="sm">Block number</SubmitButton>
        </ToastForm>
        {blocked.length === 0 ? (
          <p className="text-sm text-muted-foreground">No numbers are blocked.</p>
        ) : (
          <ul className="divide-y divide-border">
            {blocked.map((b) => (
              <li key={b.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <div>
                  <div className="font-mono text-ink">{b.phone}</div>
                  <div className="text-xs text-muted-foreground">
                    Blocked {formatDayTime(b.createdAt, tz)}{b.note ? ` · ${b.note}` : ""}
                  </div>
                </div>
                <ConfirmActionButton
                  action={unblockPhoneAction.bind(null, b.id, undefined)}
                  label="Unblock" variant="outline" size="sm"
                  title="Unblock this number?" description={`Orders from ${b.phone} will be accepted again.`}
                  confirmLabel="Unblock" successMessage="Number unblocked"
                />
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
