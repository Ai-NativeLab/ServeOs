import { getTenantById } from "@/server/tenancy";
import { getZatcaRegistration, listEgsUnits, type ZatcaEgsUnitView } from "@/server/fiscal/zatca/zatca-onboarding";
import {
  listZatcaAttention, listZatcaSubmissions, zatcaUnreportedSummary, type ZatcaSubmissionView,
} from "@/server/fiscal/zatca/read-model";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { Card } from "@/components/ui/card";
import { TIER_CHIP_CLS, type ChipTier } from "@/components/dashboard/fiscal-chips";
import {
  correctSubmissionAction, makeDefaultDeviceAction, requeueSubmissionAction, rerunChecksAction, retireDeviceAction,
} from "./actions";
import { AddDeviceForm, ConnectDeviceForm, RegistrationForm, RenewDeviceForm, type RegistrationValues } from "./ZatcaForms";
import {
  DOCUMENT_KIND_LABEL, SUBMISSION_STATUS_CHIP, UNIT_STATUS, certificateExpiry, certificateExpiryLabel, deviceStage,
  failedChecks, formatInstant, lateReportingWarning,
} from "./view-model";

/**
 * The owner's ZATCA ("Fatoora") dashboard for a Saudi tenant: tax registration,
 * devices and their onboarding, and the state of every tax document.
 *
 * A server component that only READS; every change goes through `./actions`.
 * Nothing rendered here comes from a key, a secret reference or signed XML —
 * the services it calls return views that do not carry them.
 */
const SUBMISSIONS_PAGE_SIZE = 50;

function Chip({ tier, children }: { tier: ChipTier; children: React.ReactNode }) {
  return <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${TIER_CHIP_CLS[tier]}`}>{children}</span>;
}

function Banner({ tone, children }: { tone: "amber" | "red"; children: React.ReactNode }) {
  const cls = tone === "red"
    ? "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400"
    : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400";
  return <div role="alert" className={`mb-4 rounded-lg border px-4 py-3 text-sm ${cls}`}>{children}</div>;
}

function DeviceCard({ unit, now, tz }: { unit: ZatcaEgsUnitView; now: Date; tz: string }) {
  const stage = deviceStage(unit.status);
  const status = UNIT_STATUS[unit.status];
  const expiry = certificateExpiry(unit.certificateNotAfter, now);
  const failed = failedChecks(unit.complianceReport);
  return (
    <Card className="grid gap-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-medium">{unit.name}</h3>
          <p className="break-all font-mono text-xs text-muted-foreground">{unit.egsSerial}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {unit.isDefault && <Chip tier="blue">Default — signs online orders and tills without their own device</Chip>}
          <Chip tier={status.tier}>{status.label}</Chip>
        </div>
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
        <div><dt className="text-xs text-muted-foreground">Documents issued</dt><dd>{unit.lastIcv}</dd></div>
        <div>
          <dt className="text-xs text-muted-foreground">Certificate</dt>
          <dd className={expiry.state === "expired" ? "text-red-600 dark:text-red-400" : expiry.state === "expiring" ? "text-amber-700 dark:text-amber-400" : ""}>
            {certificateExpiryLabel(expiry)}
            {unit.certificateNotAfter && <span className="text-muted-foreground"> · {formatInstant(unit.certificateNotAfter, tz)}</span>}
          </dd>
        </div>
        <div><dt className="text-xs text-muted-foreground">Location · industry</dt><dd>{unit.location ?? "—"} · {unit.industry ?? "—"}</dd></div>
      </dl>

      {failed.length > 0 && stage === "checks-failed" && (
        <div className="rounded-md border border-red-500/40 bg-red-500/5 p-3 text-sm">
          <p className="font-medium text-red-700 dark:text-red-400">ZATCA did not accept every compliance document:</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {failed.map((check) => (
              <li key={check.document}><span className="font-medium">{check.document}</span> — {check.messages.join("; ")}</li>
            ))}
          </ul>
          <p className="mt-2 text-muted-foreground">
            <span className="font-medium">If the reason is about the invoice itself</span> — the address, the building
            number or postal code, the seller name — correct the tax registration above and run the checks again. No new
            one-time password is needed.
          </p>
          <p className="mt-2 text-muted-foreground">
            <span className="font-medium">If it is about the certificate, the VAT number or the device</span>, running
            the checks again cannot help: those were fixed in this device&apos;s certificate request when it was made.
            Retire this device, correct the tax registration, and add a new device — that takes a new one-time password.
          </p>
        </div>
      )}

      {(stage === "needs-password" || stage === "checks-pending" || stage === "ready-to-activate") && (
        <ConnectDeviceForm unitId={unit.id} stage={stage} />
      )}
      {stage === "checks-failed" && (
        <ToastForm action={rerunChecksAction} successMessage="Compliance checks passed — device connected to ZATCA">
          <input type="hidden" name="unitId" value={unit.id} />
          <SubmitButton>Run the checks again</SubmitButton>
        </ToastForm>
      )}
      {stage === "active" && !unit.isDefault && (
        <ToastForm action={makeDefaultDeviceAction} successMessage="Default device changed">
          <input type="hidden" name="unitId" value={unit.id} />
          <SubmitButton variant="outline" size="sm">Make this the default device</SubmitButton>
        </ToastForm>
      )}
      {(stage === "active" || stage === "suspended") && (
        <details className="rounded-md border p-3">
          <summary className="cursor-pointer text-sm font-medium">
            {expiry.state === "valid" ? "Renew certificate" : "Renew certificate — needed"}
          </summary>
          <div className="mt-3"><RenewDeviceForm unitId={unit.id} /></div>
        </details>
      )}
      {stage !== "retired" && (
        <ToastForm action={retireDeviceAction} successMessage="Device retired">
          <input type="hidden" name="unitId" value={unit.id} />
          <SubmitButton variant="outline" size="sm">{stage === "checks-failed" ? "Retire and replace this device" : "Retire device"}</SubmitButton>
          <span className="ml-3 text-xs text-muted-foreground">
            {stage === "active" || stage === "suspended"
              ? "Stops ServeOS signing with it; invoices it already issued are still reported. Revoke its certificate in the Fatoora portal only after they all show as reported — a revoked certificate can no longer send them."
              : "Removes it from use so you can add a replacement below."}
          </span>
        </ToastForm>
      )}
    </Card>
  );
}

function SubmissionRow({ row, tz }: { row: ZatcaSubmissionView; tz: string }) {
  const detail = [row.ownerMessage, ...row.zatcaMessages].filter(Boolean);
  return (
    <tr className="border-t align-top">
      <td className="px-3 py-2">{DOCUMENT_KIND_LABEL[row.kind]}</td>
      <td className="px-3 py-2 font-mono text-xs">{row.invoiceNumber ?? "—"}</td>
      <td className="px-3 py-2">#{row.orderNumber}</td>
      <td className="px-3 py-2">{row.icv ?? "—"}</td>
      <td className="px-3 py-2">
        <div className="flex flex-wrap gap-1">
          <Chip tier={SUBMISSION_STATUS_CHIP[row.status]}>{row.status === "pending" && !row.issued ? "not issued yet" : row.status}</Chip>
          {row.hasWarnings && <Chip tier="amber">warnings</Chip>}
          {row.lateRisk && <Chip tier="red">24h deadline</Chip>}
        </div>
      </td>
      <td className="px-3 py-2 text-xs text-muted-foreground">
        {detail.length > 0 ? <ul className="space-y-1">{detail.map((line, index) => <li key={index}>{line}</li>)}</ul> : "—"}
        {row.lastError && row.status !== "reported" && row.status !== "cleared" && (
          <details className="mt-1"><summary className="cursor-pointer">Detail for support</summary><p className="break-all">{row.lastError}</p></details>
        )}
      </td>
      <td className="px-3 py-2 text-xs text-muted-foreground">{formatInstant(row.issuedAt ?? row.createdAt, tz)}</td>
      <td className="px-3 py-2">
        {row.action === "requeue" && (
          <ToastForm action={requeueSubmissionAction} successMessage="Queued — it will be tried again on the next pass">
            <input type="hidden" name="submissionId" value={row.id} />
            <SubmitButton variant="outline" size="sm">Try again</SubmitButton>
          </ToastForm>
        )}
        {row.action === "correct" && (
          <ToastForm action={correctSubmissionAction} successMessage="Corrected document queued">
            <input type="hidden" name="submissionId" value={row.id} />
            <SubmitButton variant="outline" size="sm">Issue corrected document</SubmitButton>
          </ToastForm>
        )}
      </td>
    </tr>
  );
}

export async function ZatcaDashboard({ tenantId }: { tenantId: string }) {
  const now = new Date();
  const [registration, units, submissions, attention, unreported, tenant] = await Promise.all([
    getZatcaRegistration(tenantId),
    listEgsUnits(tenantId),
    listZatcaSubmissions(tenantId, { limit: SUBMISSIONS_PAGE_SIZE, now }),
    listZatcaAttention(tenantId),
    zatcaUnreportedSummary(tenantId),
    getTenantById(tenantId),
  ]);
  const tz = tenant?.timezone ?? "Asia/Riyadh";
  const late = lateReportingWarning({ rows: submissions, unreported, now });
  const hasActiveDevice = units.some((unit) => unit.status === "active");
  const values: RegistrationValues | null = registration && {
    vatNumber: registration.vatNumber, sellerNameAr: registration.sellerNameAr, sellerNameEn: registration.sellerNameEn,
    sellerIdScheme: registration.sellerIdScheme, sellerId: registration.sellerId, street: registration.address.street,
    additionalStreet: registration.address.additionalStreet ?? null, buildingNumber: registration.address.buildingNumber,
    district: registration.address.district, city: registration.address.city, postalCode: registration.address.postalCode,
    environment: registration.environment, deliveryFeeVat: registration.deliveryFeeVat,
  };
  const expiring = units.filter((unit) => unit.status === "active" && certificateExpiry(unit.certificateNotAfter, now).state !== "valid");

  return (
    <>
      <PageHeader
        eyebrow="Fiscal"
        title="ZATCA e-invoicing"
        description="Saudi tax invoices (Fatoora): the seller identity on every invoice, the devices that sign them, and what ZATCA has received."
      />

      {late && <Banner tone={late.pastDeadline ? "red" : "amber"}>{late.message} Check the device certificate below; ServeOS keeps sending.</Banner>}
      {expiring.map((unit) => (
        <Banner key={unit.id} tone="amber">
          The certificate of “{unit.name}” — {certificateExpiryLabel(certificateExpiry(unit.certificateNotAfter, now)).toLowerCase()}. Renew it below;
          once it lapses, invoices are still issued but ZATCA stops accepting them.
        </Banner>
      ))}
      {registration && !hasActiveDevice && (
        <Banner tone="amber">
          No device is connected to ZATCA yet, so no tax invoices are being issued. Add a device and connect it below.
        </Banner>
      )}
      {registration?.deliveryFeeVat === "not_decided" && (
        <Banner tone="amber">
          VAT on delivery fees is marked “not decided”: orders with a delivery fee are waiting without a tax invoice.
        </Banner>
      )}

      {attention.length > 0 && (
        <>
          <h2 className="eyebrow mb-3 text-muted-foreground">Orders whose tax invoice needs attention</h2>
          <Card className="mb-8 p-5">
            <ul className="space-y-2 text-sm">
              {attention.map((entry) => (
                <li key={entry.submissionId}>
                  <span className="font-medium">Order #{entry.orderNumber}</span>{" "}
                  <span className="text-muted-foreground">
                    · {DOCUMENT_KIND_LABEL[entry.kind].toLowerCase()} {entry.issued ? "issued but not sent" : entry.status === "failed" ? "could not be issued" : "waiting to be issued"}
                  </span>
                  <div className="text-muted-foreground">{entry.ownerMessage}</div>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}

      <h2 className="eyebrow mb-3 text-muted-foreground">Tax registration</h2>
      <Card className="mb-8 p-5">
        <RegistrationForm values={values} environmentLocked={hasActiveDevice} />
      </Card>

      <h2 className="eyebrow mb-3 text-muted-foreground">Devices</h2>
      {registration ? (
        <div className="mb-8 grid gap-4">
          {units.map((unit) => <DeviceCard key={unit.id} unit={unit} now={now} tz={tz} />)}
          <Card className="p-5">
            <h3 className="mb-3 font-medium">{units.length === 0 ? "Add your first device" : "Add another device"}</h3>
            <p className="mb-4 text-sm text-muted-foreground">
              A device is what ZATCA issues a certificate to. ServeOS signs on its own servers, so one device normally
              covers every till and online order; add more only if you want separate invoice sequences.
            </p>
            <AddDeviceForm />
          </Card>
        </div>
      ) : (
        <div className="mb-8">
          <EmptyState title="Save the tax registration first" description="A device is registered with ZATCA under the taxpayer's VAT number, so that comes first." />
        </div>
      )}

      <h2 className="eyebrow mb-3 text-muted-foreground">Tax documents</h2>
      {submissions.length === 0 ? (
        <EmptyState title="No tax documents yet" description="Each sale's simplified tax invoice, and each refund's credit note, appears here with what ZATCA said about it." />
      ) : (
        <Card className="overflow-x-auto p-0">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                {["Document", "Number", "Order", "Counter", "Status", "What ZATCA / ServeOS says", "Issued", ""].map((heading) => (
                  <th key={heading} className="px-3 py-2 font-medium">{heading}</th>
                ))}
              </tr>
            </thead>
            <tbody>{submissions.map((row) => <SubmissionRow key={row.id} row={row} tz={tz} />)}</tbody>
          </table>
        </Card>
      )}
      {unreported.count > 0 && !late && (
        <p className="mt-3 text-xs text-muted-foreground">
          {unreported.count} issued {unreported.count === 1 ? "document is" : "documents are"} on the way to ZATCA.
          Simplified invoices must arrive within 24 hours of being issued.
        </p>
      )}
    </>
  );
}
