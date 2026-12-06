// src/app/admin/tenants/[id]/page.tsx
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSuperAdminOrRedirect } from "@/server/auth/admin-context";
import { getTenantDetail, listAuditLogs } from "@/server/platform";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { activateTenantAction, cancelSubscriptionAction, forceActiveAction, forceActiveUntilAction, markPaidAction, suspendTenantAction } from "./actions";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export default async function TenantDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requireSuperAdminOrRedirect();
  const { id } = await params;
  const detail = await getTenantDetail(id);
  if (!detail) notFound();
  const { tenant, plan, subscription, branchCount, productCount, publishedProductCount, orderCount } = detail;
  const {rows: audit} = await listAuditLogs({ tenantId: id, limit: 25 });

  return (
    <>
      <PageHeader
        eyebrow={tenant.vertical}
        title={tenant.name}
        description={`${tenant.slug} · ${tenant.country}`}
        action={<Link href="/admin/tenants" className="text-sm text-primary hover:underline">← All tenants</Link>}
      />
      <div className="mb-4 flex flex-wrap gap-2">
        <Badge variant={tenant.status === "active" ? "default" : tenant.status === "suspended" ? "destructive" : "outline"}>{tenant.status}</Badge>
        {plan && <Badge variant="secondary">{plan.name}</Badge>}
        {subscription?.status && <Badge variant="outline">{subscription.status}</Badge>}
      </div>

      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="audit">Audit</TabsTrigger>
          <TabsTrigger value="billing">Billing</TabsTrigger>
        </TabsList>

        <TabsContent value="overview">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Card><CardContent className="py-4"><div className="text-2xl font-bold">{branchCount}</div><div className="text-xs text-muted-foreground">Branches</div></CardContent></Card>
            <Card><CardContent className="py-4"><div className="text-2xl font-bold">{publishedProductCount}/{productCount}</div><div className="text-xs text-muted-foreground">Published products</div></CardContent></Card>
            <Card><CardContent className="py-4"><div className="text-2xl font-bold">{orderCount}</div><div className="text-xs text-muted-foreground">Orders</div></CardContent></Card>
            <Card><CardContent className="py-4"><div className="text-2xl font-bold">{tenant.currency}</div><div className="text-xs text-muted-foreground">Currency</div></CardContent></Card>
          </div>
          <Card className="mt-3">
            <CardHeader><CardTitle>Profile</CardTitle></CardHeader>
            <CardContent className="text-sm space-y-1">
              <div><span className="text-muted-foreground">Tagline:</span> {tenant.tagline ?? "—"}</div>
              <div><span className="text-muted-foreground">Timezone:</span> {tenant.timezone}</div>
              <div><span className="text-muted-foreground">Created:</span> {tenant.createdAt.toISOString().slice(0, 10)}</div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="audit">
          <Card>
            <CardHeader><CardTitle>Audit trail</CardTitle></CardHeader>
            <CardContent className="space-y-2 text-sm">
              {audit.length === 0 && <p className="text-muted-foreground">No audit events.</p>}
              {audit.map((a) => (
                <div key={a.id} className="flex items-center justify-between gap-3">
                  <span><Badge variant="outline">{a.action}</Badge></span>
                  <span className="text-xs text-muted-foreground">{a.createdAt.toISOString().slice(0, 16).replace("T", " ")}</span>
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="billing">
          <Card>
            <CardHeader><CardTitle>Subscription & billing</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="text-sm space-y-1">
                <div><span className="text-muted-foreground">Plan:</span> {plan ? `${plan.name} (${plan.priceMonthly} ${plan.currency}/mo)` : "—"}</div>
                <div><span className="text-muted-foreground">Subscription status:</span> <Badge variant="outline">{subscription?.status ?? "none"}</Badge></div>
                <div><span className="text-muted-foreground">Trial ends:</span> {subscription?.trialEndsAt ? subscription.trialEndsAt.toISOString().slice(0, 10) : "—"}</div>
                <div><span className="text-muted-foreground">Period ends:</span> {subscription?.currentPeriodEnd ? subscription.currentPeriodEnd.toISOString().slice(0, 10) : "—"}</div>
              </div>
              {/* "Force active" grants a real period — one month by default,
                  or to the date chosen here — so the status, what the tenant is
                  entitled to and the lifecycle job all agree. */}
              <ToastForm
                action={forceActiveUntilAction.bind(null, id)}
                successMessage="Subscription set active until the chosen date"
                className="flex flex-wrap items-end gap-2"
              >
                <div className="grid gap-1.5">
                  <Label htmlFor="until">Active without payment until</Label>
                  <Input id="until" name="until" type="date" required className="w-44" />
                </div>
                <SubmitButton variant="outline" size="sm">Set end date</SubmitButton>
              </ToastForm>
              <div className="flex flex-wrap gap-2">
                <ConfirmActionButton
                  action={() => forceActiveAction(id)}
                  label="Force active"
                  title="Force subscription active"
                  description="Set this tenant's subscription active without payment for one month from today. To choose another end date, use the date field above."
                  confirmLabel="Force active"
                  variant="default"
                  successMessage="Subscription set to active"
                />
                <ConfirmActionButton
                  action={() => markPaidAction(id)}
                  label="Mark paid"
                  title="Mark as paid"
                  description="Mark the latest open invoice paid and activate the subscription."
                  confirmLabel="Mark paid"
                  variant="default"
                  successMessage="Marked paid"
                />
                <ConfirmActionButton
                  action={() => cancelSubscriptionAction(id)}
                  label="Cancel subscription"
                  title="Cancel subscription"
                  description="Cancel this tenant's subscription immediately."
                  confirmLabel="Cancel"
                  variant="destructive"
                  successMessage="Subscription canceled"
                />
                 <ConfirmActionButton
                   action={() => suspendTenantAction(id)}
                   label="Suspend tenant"
                   title="Suspend tenant"
                   description="Suspend this tenant. The storefront will stop serving."
                   confirmLabel="Suspend"
                   variant="destructive"
                   successMessage="Tenant suspended"
                 />
                 <ConfirmActionButton
                   action={() => activateTenantAction(id)}
                   label="Reactivate tenant"
                   title="Reactivate tenant"
                   description="Reactivate this tenant and resume storefront serving."
                   confirmLabel="Reactivate"
                   variant="default"
                   successMessage="Tenant reactivated"
                 />
               </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </>
  );
}
