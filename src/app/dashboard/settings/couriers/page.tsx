import { requireCouriersPermission } from "../couriers-permission";
import { listCourierAccounts, availableCouriers, COURIER_NAMES, credentialsKeyConfigured, type CourierAccountView } from "@/server/shipping/couriers";
import type { CourierCode } from "@/server/shipping/couriers/types";
import { getCapabilities, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { connectCourierAction, testCourierAction, disconnectCourierAction, rotateCourierWebhookAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Credential inputs are write-only: never pre-filled, autocomplete off. */
function Secret({ name, label, id }: { name: string; label: string; id: string }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={name} type="password" autoComplete="off" required />
    </div>
  );
}

function Field({ name, label, id, placeholder, type = "text", required = true }: { name: string; label: string; id: string; placeholder?: string; type?: string; required?: boolean }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={name} type={type} placeholder={placeholder} required={required} step={type === "number" ? "0.01" : undefined} />
    </div>
  );
}

function ConnectFields({ courier }: { courier: CourierCode }) {
  const id = (f: string) => `${courier}-${f}`;
  if (courier === "jnt") {
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        <Field name="apiAccount" label="API account" id={id("apiAccount")} />
        <Secret name="privateKey" label="Private key" id={id("privateKey")} />
        <Field name="customerCode" label="Customer code" id={id("customerCode")} />
        <Secret name="password" label="Customer password" id={id("password")} />
        <Field name="senderName" label="Sender name" id={id("senderName")} />
        <Field name="senderPhone" label="Sender phone" id={id("senderPhone")} />
        <Field name="senderGovernorate" label="Sender governorate" id={id("senderGovernorate")} placeholder="القاهرة" />
        <Field name="senderCity" label="Sender city / area" id={id("senderCity")} />
        <Field name="senderStreet" label="Sender street" id={id("senderStreet")} />
        <Field name="defaultWeightKg" label="Parcel weight (kg)" id={id("weight")} type="number" placeholder="1" required={false} />
      </div>
    );
  }
  return <Secret name="apiKey" label="API key" id={id("apiKey")} />;
}

const HELP: Record<CourierCode, string> = {
  bosta: "Create an API key in the Bosta dashboard under Settings → API Integration. ServeOS registers its webhook on every delivery it creates.",
  jnt: "J&T Express Egypt open platform credentials, issued after J&T certifies your account. Give J&T the webhook URL below for status pushes.",
  fake: "A pretend courier for testing. It contacts nobody. An API key of \"invalid\" is refused.",
};

function Connected({ a }: { a: CourierAccountView }) {
  return (
    <Card className="p-5" data-testid={`courier-${a.courier}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="text-sm space-y-1">
          <h2 className="font-display text-lg font-bold text-ink">{a.name}</h2>
          <p>
            Connected · <span className="font-mono">{a.credentialsHint}</span>
            {a.environment === "sandbox" && <span className="ms-2 rounded-full bg-muted px-2 py-0.5 text-xs">Sandbox</span>}
          </p>
          <p className="text-muted-foreground">
            {a.lastTestedAt
              ? `Last test ${a.lastTestOk ? "passed" : "failed"} — ${a.lastTestedAt.toLocaleString()}`
              : "Not tested yet"}
          </p>
          <p className="text-muted-foreground break-all">Webhook URL: <span className="font-mono text-xs">{a.webhookUrl}</span></p>
        </div>
        <div className="flex gap-2">
          <ToastForm action={testCourierAction.bind(null, a.courier)} successMessage="Connection works">
            <SubmitButton variant="outline" size="sm">Test</SubmitButton>
          </ToastForm>
          <ConfirmActionButton
            action={rotateCourierWebhookAction.bind(null, a.courier)}
            label="Rotate webhook URL"
            size="sm"
            variant="ghost"
            title={`Rotate ${a.name}'s webhook URL?`}
            description={a.courier === "jnt"
              ? "A new webhook URL and token are issued and the old ones stop working at once. Give J&T the new URL. Status updates in between come from polling."
              : "A new webhook URL and token are issued and the old ones stop working at once. Parcels booked before now keep calling the old URL and are refused; their status keeps updating through polling."}
            successMessage="Webhook URL rotated"
          />
          <ConfirmActionButton
            action={disconnectCourierAction.bind(null, a.courier)}
            label="Disconnect"
            size="sm"
            variant="ghost"
            title={`Disconnect ${a.name}?`}
            description="The stored credentials are deleted. Orders already sent keep their tracking numbers, but their status stops updating."
            successMessage="Courier disconnected"
          />
        </div>
      </div>
      <details className="mt-3">
        <summary className="cursor-pointer text-sm font-medium text-primary">Replace credentials</summary>
        <ToastForm action={connectCourierAction.bind(null, a.courier)} successMessage="Credentials replaced" className="mt-3 space-y-3">
          <ConnectFields courier={a.courier} />
          <EnvironmentField courier={a.courier} />
          <SubmitButton variant="outline">Test and save</SubmitButton>
        </ToastForm>
      </details>
    </Card>
  );
}

function EnvironmentField({ courier }: { courier: CourierCode }) {
  if (courier === "fake") return null;
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" name="environment" value="sandbox" /> Sandbox account
      {courier === "bosta" && <span className="text-xs text-muted-foreground">(Bosta&apos;s staging host is not in its v2 documentation)</span>}
    </label>
  );
}

export default async function CouriersSettingsPage() {
  const { tenantId, tenant } = await requireCouriersPermission();
  const caps = getCapabilities(selectStorefrontTemplate(tenant?.vertical as VerticalId));
  if (!caps.shipping) {
    return (
      <>
        <PageHeader eyebrow="Settings" title="Couriers" />
        <EmptyState title="Couriers aren't available for your business type" description="Couriers deliver shipped orders, which your business type does not offer." />
      </>
    );
  }
  if (!credentialsKeyConfigured()) {
    return (
      <>
        <PageHeader eyebrow="Settings" title="Couriers" />
        <EmptyState title="Courier integrations are not set up on this server" description="The server needs COURIER_CREDENTIALS_KEY before courier credentials can be stored." />
      </>
    );
  }
  const accounts = await listCourierAccounts(tenantId);
  const connected = new Set(accounts.map((a) => a.courier));
  const notConnected = availableCouriers().filter((c) => !connected.has(c));
  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Couriers"
        description="Connect your own courier accounts to send shipped orders, print airway bills and follow deliveries. Credentials are encrypted and never shown again."
      />
      <div className="space-y-4 mb-6">
        {accounts.map((a) => <Connected key={a.id} a={a} />)}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        {notConnected.map((c) => (
          <Card key={c} className="p-5">
            <h2 className="eyebrow text-primary mb-1">Connect {COURIER_NAMES[c]}</h2>
            <p className="text-xs text-muted-foreground mb-3">{HELP[c]}</p>
            <ToastForm action={connectCourierAction.bind(null, c)} successMessage={`${COURIER_NAMES[c]} connected`} className="space-y-3">
              <ConnectFields courier={c} />
              <EnvironmentField courier={c} />
              <SubmitButton>Test and connect</SubmitButton>
            </ToastForm>
          </Card>
        ))}
      </div>
    </>
  );
}
