"use client";

import { useActionState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { addDeviceAction, onboardDeviceAction, renewDeviceAction, saveRegistrationAction } from "./actions";
import { IDLE, type DeviceStage, type FormState } from "./view-model";

const selectCls = "rounded-md border bg-background px-3 py-1.5 text-sm h-9";

function Field({
  name, label, state, defaultValue, hint, placeholder, dir, inputMode, autoComplete,
}: {
  name: string; label: string; state: FormState; defaultValue?: string | null; hint?: string; placeholder?: string;
  dir?: "rtl" | "ltr"; inputMode?: "numeric" | "text"; autoComplete?: string;
}) {
  const error = state.fields[name];
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={name}>{label}</Label>
      <Input
        id={name} name={name} defaultValue={defaultValue ?? ""} placeholder={placeholder} dir={dir} inputMode={inputMode}
        autoComplete={autoComplete} aria-invalid={error ? true : undefined} aria-describedby={error ? `${name}-error` : undefined}
      />
      {error
        ? <p id={`${name}-error`} className="text-xs text-red-600 dark:text-red-400">{error}</p>
        : hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function Outcome({ state }: { state: FormState }) {
  if (!state.message) return null;
  return (
    <p aria-live="polite" className={state.ok ? "text-sm text-green-700 dark:text-green-400" : "text-sm text-red-600 dark:text-red-400"}>
      {state.message}
    </p>
  );
}

function Submit({ pending, children }: { pending: boolean; children: ReactNode }) {
  return <Button type="submit" disabled={pending}>{pending ? "Working…" : children}</Button>;
}

export type RegistrationValues = {
  vatNumber: string; sellerNameAr: string; sellerNameEn: string | null; sellerIdScheme: string; sellerId: string;
  street: string; additionalStreet: string | null; buildingNumber: string; district: string; city: string; postalCode: string;
  environment: string; deliveryFeeVat: string;
};

/** Tax registration: the seller identity printed on every invoice. */
export function RegistrationForm({ values, environmentLocked }: { values: RegistrationValues | null; environmentLocked: boolean }) {
  const [state, action, pending] = useActionState(saveRegistrationAction, IDLE);
  return (
    <form action={action} className="grid gap-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          name="vatNumber" label="VAT registration number" state={state} defaultValue={values?.vatNumber} inputMode="numeric"
          placeholder="3XXXXXXXXXXXXX3" hint="15 digits, beginning and ending with 3 — as on the VAT certificate."
        />
        <div className="grid gap-1.5">
          <Label htmlFor="sellerId">Other seller ID</Label>
          <div className="flex gap-2">
            <select name="sellerIdScheme" defaultValue={values?.sellerIdScheme ?? "CRN"} className={selectCls} aria-label="ID type">
              <option value="CRN">Commercial registration</option>
              <option value="MOM">MOMRAH licence</option>
              <option value="MLS">MHRSD licence</option>
              <option value="700">700 number</option>
              <option value="SAG">MISA licence</option>
              <option value="OTH">Other</option>
            </select>
            <Input id="sellerId" name="sellerId" defaultValue={values?.sellerId ?? ""} aria-invalid={state.fields.sellerId ? true : undefined} />
          </div>
          {state.fields.sellerId
            ? <p className="text-xs text-red-600 dark:text-red-400">{state.fields.sellerId}</p>
            : <p className="text-xs text-muted-foreground">Usually the commercial registration number.</p>}
        </div>
        <Field
          name="sellerNameAr" label="Legal name (Arabic)" state={state} defaultValue={values?.sellerNameAr} dir="rtl"
          hint="Printed on every tax invoice and encoded in its QR code."
        />
        <Field name="sellerNameEn" label="Legal name (English, optional)" state={state} defaultValue={values?.sellerNameEn} />
      </div>

      <fieldset className="grid gap-4 rounded-md border p-4">
        <legend className="px-1 text-sm font-medium">Saudi national address</legend>
        <p className="text-xs text-muted-foreground">Every part is mandatory on every tax invoice, simplified ones included.</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field name="street" label="Street" state={state} defaultValue={values?.street} />
          <Field name="additionalStreet" label="Additional street (optional)" state={state} defaultValue={values?.additionalStreet} />
          <Field name="buildingNumber" label="Building number" state={state} defaultValue={values?.buildingNumber} inputMode="numeric" hint="Exactly 4 digits." />
          <Field name="district" label="District" state={state} defaultValue={values?.district} />
          <Field name="city" label="City" state={state} defaultValue={values?.city} />
          <Field name="postalCode" label="Postal code" state={state} defaultValue={values?.postalCode} inputMode="numeric" hint="Exactly 5 digits." />
        </div>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="environment">ZATCA environment</Label>
          <select id="environment" name="environment" defaultValue={values?.environment ?? "sandbox"} className={selectCls}>
            <option value="sandbox">Sandbox — developer testing, nothing is legally reported</option>
            <option value="simulation">Simulation — rehearsal against ZATCA&apos;s pre-production</option>
            <option value="production">Production — every invoice is a legal tax document</option>
          </select>
          {state.fields.environment
            ? <p className="text-xs text-red-600 dark:text-red-400">{state.fields.environment}</p>
            : <p className="text-xs text-muted-foreground">
                {environmentLocked
                  ? "A device is active: its certificate only works in the environment that issued it, so retire the device before changing this."
                  : "A device's certificate only works in the environment that issued it."}
              </p>}
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="deliveryFeeVat">VAT on delivery fees</Label>
          <select id="deliveryFeeVat" name="deliveryFeeVat" defaultValue={values?.deliveryFeeVat ?? "standard_inclusive"} className={selectCls}>
            <option value="standard_inclusive">Standard rate, VAT already inside the fee</option>
            <option value="not_decided">Not decided yet</option>
          </select>
          <p className="text-xs text-muted-foreground">
            Standard rate: the delivery fee is invoiced as its own 15% line with the VAT taken out of the fee, so what the
            customer pays does not change. Not decided: orders with a delivery fee wait without a tax invoice until you
            choose. Confirm the treatment with your tax adviser.
          </p>
        </div>
      </div>

      <div className="flex items-center gap-4">
        <Submit pending={pending}>Save tax registration</Submit>
        <Outcome state={state} />
      </div>
    </form>
  );
}

export function AddDeviceForm() {
  const [state, action, pending] = useActionState(addDeviceAction, IDLE);
  return (
    <form action={action} className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <Field name="name" label="Device name" state={state} placeholder="Main branch" hint="Your own name for it; it appears on the Fatoora portal." />
        <Field name="location" label="Location" state={state} placeholder="RRRD2929" hint="Preferably the branch's short national address." />
        <Field name="industry" label="Industry" state={state} placeholder="Restaurants" />
      </div>
      <div className="flex items-center gap-4">
        <Submit pending={pending}>Add device</Submit>
        <Outcome state={state} />
      </div>
    </form>
  );
}

/**
 * The step of onboarding that needs the owner: a one-time password from the
 * Fatoora portal. The input is never pre-filled and never echoed back — the
 * form resets after every attempt.
 */
function PasswordStep({
  unitId, action, state, pending, submitLabel, intro, portalStep,
}: {
  unitId: string; action: (formData: FormData) => void; state: FormState; pending: boolean; submitLabel: string; intro: string;
  /** What to click in the portal — its own wording (Technical Guidelines §3.3.2). */
  portalStep: string;
}) {
  return (
    <form action={action} className="grid gap-3">
      <input type="hidden" name="unitId" value={unitId} />
      <p className="text-sm">{intro}</p>
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>Sign in to ZATCA&apos;s Fatoora portal with the taxpayer&apos;s account.</li>
        <li>{portalStep}</li>
        <li>Type it below and continue. It works for about one hour and only once — if it has expired, generate another.</li>
      </ol>
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor={`otp-${unitId}`}>One-time password</Label>
          <Input
            id={`otp-${unitId}`} name="otp" inputMode="numeric" autoComplete="one-time-code" className="w-40 font-mono"
            aria-invalid={state.fields.otp ? true : undefined}
          />
        </div>
        <Submit pending={pending}>{submitLabel}</Submit>
      </div>
      {state.fields.otp && <p className="text-xs text-red-600 dark:text-red-400">{state.fields.otp}</p>}
      <Outcome state={state} />
    </form>
  );
}

export function ConnectDeviceForm({ unitId, stage }: { unitId: string; stage: DeviceStage }) {
  const [state, action, pending] = useActionState(onboardDeviceAction, IDLE);
  if (stage === "needs-password") {
    return (
      <PasswordStep
        unitId={unitId} action={action} state={state} pending={pending} submitLabel="Connect to ZATCA"
        portalStep="Open the tile “Onboard new solution unit/device”, click “Generate OTP code” and generate a code for one device."
        intro="Connecting this device takes one thing from you: a one-time password from ZATCA. ServeOS does the rest — it creates the device's key, requests its certificate, runs ZATCA's compliance checks and activates it."
      />
    );
  }
  // A compliance certificate already exists: no password is needed to continue.
  return (
    <form action={action} className="grid gap-3">
      <input type="hidden" name="unitId" value={unitId} />
      <div className="flex items-center gap-4">
        <Submit pending={pending}>{stage === "ready-to-activate" ? "Finish activation" : "Run the compliance checks"}</Submit>
        <Outcome state={state} />
      </div>
    </form>
  );
}

export function RenewDeviceForm({ unitId }: { unitId: string }) {
  const [state, action, pending] = useActionState(renewDeviceAction, IDLE);
  return (
    <PasswordStep
      unitId={unitId} action={action} state={state} pending={pending} submitLabel="Renew certificate"
      portalStep="Open “Renew Existing Cryptographic Stamp Identifier (CSID)”, choose this device and generate its OTP code."
      intro="Renewing replaces this device's key and certificate; its invoice numbering carries on unchanged."
    />
  );
}
