import { requirePaymentGatewayPermission } from "../../payment-gateway-permission";
import { getGatewaySummary, PAYMENT_WINDOW_MIN, PAYMENT_WINDOW_MAX } from "@/server/payments/gateway/config";
import { credentialsKeyConfigured } from "@/server/payments/gateway/credentials";
import { gatewayWebhookUrl } from "@/server/payments/gateway/urls";
import { connectGatewayAction, testGatewayAction, disconnectGatewayAction, setPaymentWindowAction, startPaymentPreviewAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * Connect the store's OWN Paymob account (#49). The money goes from the
 * customer to the merchant's Paymob account; ServeOS never holds it and takes
 * no cut. Keys are write-only from here: once saved, the page shows which
 * account is connected and whether it answers — never a key.
 */
export default async function OnlinePaymentsSettingsPage() {
  const { tenantId } = await requirePaymentGatewayPermission();
  const summary = await getGatewaySummary(tenantId);
  const webhookUrl = gatewayWebhookUrl("paymob");
  const keyReady = credentialsKeyConfigured();

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Online payments"
        description="Let customers pay by card or mobile wallet at checkout, through your own Paymob account. Payments go straight to your Paymob account — ServeOS never holds your money and takes no cut."
      />

      {!keyReady && (
        <div className="mb-6 max-w-2xl rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">
          Online payments can&apos;t be connected yet: the platform&apos;s credential encryption key is not configured. Contact ServeOS support.
        </div>
      )}

      {summary && (
        <Card className="mb-6 max-w-2xl p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="eyebrow text-primary">Connected · Paymob</div>
              <p className="mt-1 text-sm">
                Account <span className="font-mono">{summary.merchantAccountId}</span> ·{" "}
                {summary.mode === "live" ? (
                  <span className="font-semibold">Live</span>
                ) : (
                  <span className="font-semibold text-amber-700 dark:text-amber-300">Test mode — not offered to customers</span>
                )}
              </p>
              <p className="text-xs text-muted-foreground">
                Card {summary.cardIntegrationId ? <span className="font-mono">#{summary.cardIntegrationId}</span> : "off"} · Wallet{" "}
                {summary.walletIntegrationId ? <span className="font-mono">#{summary.walletIntegrationId}</span> : "off"} · Last test{" "}
                {summary.lastTestedAt ? `${summary.lastTestOk ? "passed" : "FAILED"} ${summary.lastTestedAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : "never"}
              </p>
            </div>
            <div className="flex gap-2">
              <ToastForm action={testGatewayAction} successMessage="Paymob answered — the connection works">
                <SubmitButton variant="outline" size="sm">Test connection</SubmitButton>
              </ToastForm>
              <ConfirmActionButton
                action={disconnectGatewayAction}
                label="Disconnect"
                size="sm"
                title="Disconnect Paymob?"
                description="Card and wallet disappear from checkout immediately and the saved keys are deleted. Orders already waiting for payment will expire. Refunding past online payments needs the account connected again."
                successMessage="Paymob disconnected"
              />
            </div>
          </div>
          {summary.mode !== "live" && (
            <div className="mt-4 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm">
              <p>
                In test mode, customers do not see card or wallet at checkout — a test payment would hand over real goods.
                Preview it yourself: this opens your store with card and wallet enabled for you only, for 30 minutes.
              </p>
              <ToastForm action={startPaymentPreviewAction} successMessage="Opening your store" className="mt-2">
                <SubmitButton variant="outline" size="sm">Preview checkout (test mode)</SubmitButton>
              </ToastForm>
            </div>
          )}
          <ToastForm action={setPaymentWindowAction} successMessage="Payment window saved" className="mt-4 flex items-end gap-2">
            <div className="grid gap-1.5">
              <Label htmlFor="window">Time to pay (minutes)</Label>
              <Input id="window" name="paymentWindowMinutes" type="number" min={PAYMENT_WINDOW_MIN} max={PAYMENT_WINDOW_MAX} defaultValue={summary.paymentWindowMinutes} className="w-28" />
            </div>
            <SubmitButton variant="outline" size="sm">Save</SubmitButton>
          </ToastForm>
          <p className="mt-1 text-xs text-muted-foreground">
            An order not paid within this time is cancelled and its stock is released. The customer can retry payment until then.
          </p>
        </Card>
      )}

      <Card className="mb-6 max-w-2xl p-5">
        <div className="eyebrow text-muted-foreground">Webhook URL</div>
        <p className="mt-1 text-sm">
          In your Paymob dashboard, set this as the <strong>Transaction processed callback</strong> (webhook) URL on each integration you use. ServeOS also sends it with every payment.
        </p>
        <code className="mt-2 block break-all rounded bg-muted px-2 py-1.5 font-mono text-xs">{webhookUrl}</code>
        <p className="mt-2 text-xs text-muted-foreground">
          A payment is marked paid only when this callback arrives with a valid signature — never from the customer&apos;s browser.
        </p>
      </Card>

      <Card className="max-w-2xl p-5">
        <div className="eyebrow text-muted-foreground">{summary ? "Reconnect or switch account" : "Connect Paymob"}</div>
        <p className="mt-1 text-xs text-muted-foreground">
          Find these in your Paymob dashboard under Settings → Developers (API keys, HMAC secret) and Payment Integrations (integration IDs). Use the test or live set to match the mode you choose. Saving checks the API key with Paymob first.
        </p>
        <ToastForm action={connectGatewayAction} successMessage="Paymob connected" className="mt-4 grid gap-3">
          <fieldset className="flex gap-4 text-sm">
            <legend className="sr-only">Mode</legend>
            <label className="flex items-center gap-1.5"><input type="radio" name="mode" value="test" defaultChecked={summary?.mode !== "live"} /> Test</label>
            <label className="flex items-center gap-1.5"><input type="radio" name="mode" value="live" defaultChecked={summary?.mode === "live"} /> Live</label>
          </fieldset>
          {[
            ["secretKey", "Secret key"],
            ["publicKey", "Public key"],
            ["apiKey", "API key"],
            ["hmacSecret", "HMAC secret"],
          ].map(([name, label]) => (
            <div key={name} className="grid gap-1.5">
              <Label htmlFor={name}>{label}</Label>
              <Input id={name} name={name} type="password" autoComplete="off" required className="font-mono" />
            </div>
          ))}
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="cardIntegrationId">Card integration ID</Label>
              <Input id="cardIntegrationId" name="cardIntegrationId" inputMode="numeric" defaultValue={summary?.cardIntegrationId ?? ""} className="font-mono" />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="walletIntegrationId">Wallet integration ID</Label>
              <Input id="walletIntegrationId" name="walletIntegrationId" inputMode="numeric" defaultValue={summary?.walletIntegrationId ?? ""} className="font-mono" />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">Leave an integration ID blank to not offer that method.</p>
          <input type="hidden" name="paymentWindowMinutes" value={summary?.paymentWindowMinutes ?? 30} />
          <div><SubmitButton {...(keyReady ? {} : { disabled: true })}>{summary ? "Save and reconnect" : "Connect"}</SubmitButton></div>
        </ToastForm>
      </Card>
    </>
  );
}
