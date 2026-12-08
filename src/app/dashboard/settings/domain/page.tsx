import Link from "next/link";
import { requireTenantManagePermission } from "../profile-permission";
import { getTenantById } from "@/server/tenancy";
import { hasFeature } from "@/server/entitlements";
import { getCustomDomain } from "@/server/domains/service";
import { activeDomainProvider } from "@/server/domains/active-provider";
import { buildTenantUrl } from "@/lib/urls";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { CopyLinkButton } from "@/components/dashboard/CopyLinkButton";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { addDomainAction, removeDomainAction } from "./actions";
import { DomainStatusControls } from "./DomainStatusControls";
import { domainStatusCopy, RECORD_PURPOSE, type StatusCopy } from "./domain-copy";

const TONE: Record<StatusCopy["tone"], string> = {
  waiting: "bg-amber-100 text-amber-900",
  good: "bg-emerald-100 text-emerald-900",
  bad: "bg-red-100 text-red-900",
  off: "bg-muted text-muted-foreground",
};

/** Settings → Domain (#234). Owner only. */
export default async function DomainSettingsPage() {
  const { tenantId } = await requireTenantManagePermission();
  const tenant = await getTenantById(tenantId);
  if (!tenant) throw new Error(`Tenant not found: ${tenantId}`);
  const [entitled, domain] = await Promise.all([hasFeature(tenantId, "custom_domain"), getCustomDomain(tenantId)]);
  const configured = activeDomainProvider() !== null;
  const slugAddress = new URL(buildTenantUrl(tenant.slug)).host;

  return (
    <>
      <PageHeader
        title="Domain"
        description={`Serve your store on your own web address. It is always available at ${slugAddress} too.`}
      />

      {!entitled && !domain && (
        <Card className="p-5 max-w-2xl">
          <h2 className="font-semibold mb-1">Use your own domain</h2>
          <p className="text-sm text-muted-foreground mb-3">
            Custom domains are part of a higher plan. Your store stays available at {slugAddress}.
          </p>
          <Link href="/dashboard/settings/billing" className="text-sm font-medium text-primary underline-offset-4 hover:underline">
            See plans
          </Link>
        </Card>
      )}

      {entitled && !configured && !domain && (
        <Card className="p-5 max-w-2xl bg-muted/30">
          <p className="text-sm">Custom domains aren&apos;t available on this environment yet.</p>
        </Card>
      )}

      {entitled && configured && !domain && (
        <Card className="p-5 max-w-2xl">
          <ToastForm action={addDomainAction} successMessage="Domain added — now add the DNS records" className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="hostname">Your domain</Label>
              <Input id="hostname" name="hostname" placeholder="www.yourstore.com" autoComplete="off" spellCheck={false} required dir="ltr" />
              <p className="text-xs text-muted-foreground">
                We recommend the <span className="font-mono">www.</span> form. If you enter{" "}
                <span className="font-mono">www.yourstore.com</span>, visitors to{" "}
                <span className="font-mono">yourstore.com</span> are sent to it automatically (and the other way round).
                You need access to the domain&apos;s DNS settings.
              </p>
            </div>
            <SubmitButton className="w-fit">Add domain</SubmitButton>
          </ToastForm>
        </Card>
      )}

      {domain && (
        <DomainDetails
          domain={domain}
          copy={domainStatusCopy(domain.status, { hostname: domain.hostname, slugAddress })}
        />
      )}
    </>
  );
}

function DomainDetails({
  domain, copy,
}: {
  domain: NonNullable<Awaited<ReturnType<typeof getCustomDomain>>>;
  copy: StatusCopy;
}) {
  return (
    <div className="grid gap-4 max-w-3xl">
      <Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-mono text-base break-all" dir="ltr">{domain.hostname}</span>
            <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${TONE[copy.tone]}`}>{copy.label}</span>
          </div>
          <DomainStatusControls status={domain.status} />
        </div>
        <p className="text-sm text-muted-foreground" aria-live="polite">{copy.body}</p>
      </Card>

      {domain.hosts.map((host) => (
        <Card key={host.hostname} className="p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
            <h2 className="font-semibold">
              <span className="font-mono" dir="ltr">{host.hostname}</span>
              {host.role === "redirect" && <span className="text-sm font-normal text-muted-foreground"> — redirects to {domain.hostname}</span>}
            </h2>
            {host.lastCheckedAt && (
              <span className="text-xs text-muted-foreground">Last checked {host.lastCheckedAt.toISOString().slice(0, 16).replace("T", " ")} UTC</span>
            )}
          </div>
          {host.lastError && <p className="text-sm text-red-700 mb-3">{host.lastError}</p>}
          {host.records.length === 0 ? (
            <p className="text-sm text-muted-foreground">No records needed right now.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" dir="ltr">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="py-1.5 pr-3 font-medium">Type</th>
                    <th className="py-1.5 pr-3 font-medium">Name</th>
                    <th className="py-1.5 pr-3 font-medium">Value</th>
                    <th className="py-1.5 font-medium sr-only">Copy</th>
                  </tr>
                </thead>
                <tbody>
                  {host.records.map((r) => (
                    <tr key={`${r.type}-${r.host}-${r.value}`} className="border-t align-top">
                      <td className="py-2 pr-3 font-mono">{r.type}</td>
                      <td className="py-2 pr-3">
                        <div className="flex items-center gap-2">
                          <span className="font-mono break-all">{r.name}</span>
                          <CopyLinkButton value={r.name} label="Copy" ariaLabel={`Copy ${r.type} record name`} />
                        </div>
                        <div className="text-xs text-muted-foreground mt-1">{RECORD_PURPOSE[r.purpose]} · full name {r.host}</div>
                      </td>
                      <td className="py-2 pr-3 font-mono break-all">{r.value}</td>
                      <td className="py-2"><CopyLinkButton value={r.value} label="Copy" ariaLabel={`Copy ${r.type} record value`} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      ))}

      <div>
        <ConfirmActionButton
          action={removeDomainAction}
          label="Remove domain"
          title={`Remove ${domain.hostname}?`}
          description="Your store stops answering on this domain within about a minute and goes back to its original address. You can add a domain again later; you may need to update the DNS records."
          confirmLabel="Remove"
          successMessage="Domain removed"
          size="sm"
        />
      </div>
    </div>
  );
}
