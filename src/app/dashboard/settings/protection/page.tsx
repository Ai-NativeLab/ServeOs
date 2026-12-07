import { requireCustomersPermission } from "../../customers-permission";
import {
  listBlockedPhones, getOrderProtection, phoneConfirmationState, botCheckState, BLOCK_NOTE_MAX, MAX_DAILY_LIMIT, MIN_SECONDS_RANGE,
  type PhoneConfirmationState,
} from "@/server/risk";
import { getTenantById } from "@/server/tenancy";
import { formatDayTime } from "@/lib/datetime";
import { blockPhoneAction, unblockPhoneAction, saveOrderProtectionAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const CONFIRMATION_NOTE: Record<PhoneConfirmationState, string> = {
  off: "Off. Orders are accepted without a code.",
  waiting_on_whatsapp: "Saved, but not active yet: codes are sent only on WhatsApp, and this store has no WhatsApp sender ready (it waits on WhatsApp connect). Until then orders are accepted without a code. Codes are never sent by email.",
  tokens_unavailable: "Saved, but not active: this deployment cannot sign checkout sessions (CHECKOUT_TOKEN_SECRET is not set). Orders are accepted without a code.",
  active: "Active. Storefront orders are placed only after the shopper confirms the WhatsApp code.",
};

/** Settings → Order protection (G6, #236): limits, phone code, bot check, blocked numbers. customers:manage. */
export default async function OrderProtectionPage() {
  const ctx = await requireCustomersPermission();
  const [blocked, tenant, settings, confirmation, botCheck] = await Promise.all([
    listBlockedPhones(ctx.tenantId), getTenantById(ctx.tenantId), getOrderProtection(ctx.tenantId), phoneConfirmationState(ctx.tenantId),
    botCheckState(ctx.tenantId),
  ]);
  const tz = tenant?.timezone ?? "Africa/Cairo";

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Order protection"
        description="Rules that stop fake and refused orders on your storefront and WhatsApp. They never apply to POS sales or to orders your staff place."
      />
      <Card className="p-4 mb-4 max-w-3xl" data-testid="protection-settings">
        <h2 className="eyebrow text-primary mb-1">Rules</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          All rules are off until you turn them on. Refused attempts appear in Missed orders with the reason, so you can call the shopper.
        </p>
        <ToastForm action={saveOrderProtectionAction} successMessage="Order protection saved" className="grid gap-4">
          <fieldset className="grid gap-1.5">
            <label className="flex items-center gap-2 text-sm font-medium text-ink">
              <input type="checkbox" name="limitOn" defaultChecked={settings.maxOrdersPerPhonePerDay !== null} />
              Limit orders per phone number per day
            </label>
            <div className="flex items-center gap-2 ps-6">
              <Label htmlFor="max-orders">Maximum open orders a day</Label>
              <Input id="max-orders" name="maxOrdersPerPhonePerDay" type="number" min={1} max={MAX_DAILY_LIMIT}
                defaultValue={settings.maxOrdersPerPhonePerDay ?? 2} className="w-20" />
            </div>
            <p className="ps-6 text-xs text-muted-foreground">Counts today&rsquo;s orders from the number that were not cancelled or rejected. The shopper is told they reached the limit and to contact you.</p>
          </fieldset>
          <fieldset className="grid gap-1.5">
            <label className="flex items-center gap-2 text-sm font-medium text-ink">
              <input type="checkbox" name="phoneConfirmation" defaultChecked={settings.phoneConfirmation} />
              Confirm the phone number with a WhatsApp code before accepting an order
            </label>
            <p className="ps-6 text-xs text-muted-foreground" data-testid="phone-confirmation-state">{CONFIRMATION_NOTE[confirmation]}</p>
          </fieldset>
          <fieldset className="grid gap-1.5">
            <label className="flex items-center gap-2 text-sm font-medium text-ink">
              <input type="checkbox" name="botCheck" defaultChecked={settings.botCheck} />
              Refuse automated submissions
            </label>
            <div className="flex items-center gap-2 ps-6">
              <Label htmlFor="min-seconds">Minimum seconds on the checkout page</Label>
              <Input id="min-seconds" name="minSecondsOnPage" type="number" min={MIN_SECONDS_RANGE.min} max={MIN_SECONDS_RANGE.max}
                defaultValue={settings.minSecondsOnPage} className="w-20" />
            </div>
            <p className="ps-6 text-xs text-muted-foreground">Refuses a submit that does not come from your checkout page in the shopper&rsquo;s own browser. A submit that fills a hidden field or arrives faster than a person could fill the form is not lost: the shopper keeps everything they typed and is asked to try again in a moment, and the attempt appears in Missed orders.</p>
            {botCheck === "no_token_secret" && (
              <p className="ms-6 rounded-md border border-status-pending-fg/30 bg-status-pending/10 px-3 py-2 text-xs font-medium text-status-pending-fg" data-testid="bot-check-no-secret">
                Running without a checkout token secret: this deployment has no CHECKOUT_TOKEN_SECRET (or SUPABASE_JWT_SECRET), so checkout
                sessions cannot be signed securely and the check cannot reliably tell your checkout page from a script — in production only the
                hidden field is checked. Ask your administrator to set the secret.
              </p>
            )}
          </fieldset>
          <div><SubmitButton size="sm">Save rules</SubmitButton></div>
        </ToastForm>
      </Card>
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
