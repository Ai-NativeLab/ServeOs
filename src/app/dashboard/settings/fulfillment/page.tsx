import { Plus } from "lucide-react";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { listBranches, listDeliveryAreasForTenant, listGovernorates } from "@/server/branches/service";
import { getTenantById } from "@/server/tenancy";
import { defaultGovernoratesFor } from "@/server/checkout-config/default-areas";
import { getVatRate } from "@/server/tenancy/settings";
import {
  setAcceptingOrdersAction, setOpeningHoursAction, addAreaAction, deleteAreaAction, setVatAction,
  updateAreaAction, importAreasAction, createGovernorateAction,
} from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export default async function FulfillmentPage() {
  const { tenantId } = await requireFulfillmentPermission();
  const [branches, vatRate, allAreas, governorates, tenant] = await Promise.all([
    listBranches(tenantId),
    getVatRate(tenantId),
    listDeliveryAreasForTenant(tenantId),
    listGovernorates(tenantId),
    getTenantById(tenantId),
  ]);
  const defaults = defaultGovernoratesFor(tenant?.country ?? "EG");
  const govWord = tenant?.country === "SA" ? "region" : "governorate";
  const govName = new Map(governorates.map((g) => [g.id, g.nameEn]));
  // Areas listed by governorate (in the store's order), then the ones with none.
  const govRank = new Map(governorates.map((g, i) => [g.id, i]));
  const byGovernorate = (list: typeof allAreas) => [...list].sort((x, y) =>
    (x.governorateId ? govRank.get(x.governorateId) ?? 999 : 1000) - (y.governorateId ? govRank.get(y.governorateId) ?? 999 : 1000)
    || x.sortOrder - y.sortOrder);
  const areasByBranch = allAreas.reduce<Record<string, typeof allAreas>>((acc, a) => {
    (acc[a.branchId] ??= []).push(a);
    return acc;
  }, {});

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Ordering settings"
        description="VAT, opening hours, and delivery areas per branch."
      />

      <Card className="p-5 max-w-2xl mb-6">
        <h2 className="eyebrow text-primary mb-3">VAT</h2>
        <ToastForm action={setVatAction} successMessage="VAT rate saved" className="flex items-end gap-2">
          <div className="grid gap-1.5">
            <Label htmlFor="vatRate">Rate (%)</Label>
            <Input id="vatRate" name="vatRate" type="number" step="0.1" min="0" defaultValue={vatRate} className="w-28" />
          </div>
          <SubmitButton variant="outline">Save</SubmitButton>
        </ToastForm>
      </Card>

      <Card className="p-5 max-w-2xl mb-6">
        <h2 className="eyebrow text-primary mb-1">{govWord === "region" ? "Regions" : "Governorates"}</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Shoppers pick a {govWord}, then an area. Import them per branch from the built-in list below, or add your own here.
          {governorates.length > 0 && <> Yours: {governorates.map((g) => g.nameEn).join(", ")}.</>}
        </p>
        <ToastForm action={createGovernorateAction} successMessage="Added" className="flex flex-wrap items-end gap-2">
          <Input name="nameEn" placeholder="Name (EN)" required className="w-40" />
          <Input name="nameAr" placeholder="Name (AR)" dir="rtl" required className="w-40" />
          <SubmitButton variant="outline" size="sm"><Plus className="size-4" />Add {govWord}</SubmitButton>
        </ToastForm>
      </Card>

      <div className="space-y-6">
        {branches.map((b) => {
          const hours = b.openingHours ?? [];
          const byDay = (d: number) => hours.find((h) => h.day === d);
          return (
            <Card key={b.id} className="p-5">
              <div className="flex items-center justify-between gap-3 mb-4">
                <h2 className="font-display text-lg font-bold text-ink">{b.name}</h2>
                <ToastForm
                  action={setAcceptingOrdersAction.bind(null, b.id, !b.acceptingOrders)}
                  successMessage={b.acceptingOrders ? "Orders paused" : "You're live — accepting orders"}
                >
                  <SubmitButton variant={b.acceptingOrders ? "outline" : "default"}>
                    <span className={`size-2 rounded-full ${b.acceptingOrders ? "bg-status-ready" : "bg-status-danger"}`} />
                    {b.acceptingOrders ? "Accepting orders — pause" : "Paused — go live"}
                  </SubmitButton>
                </ToastForm>
              </div>

              <Tabs defaultValue="hours">
                <TabsList>
                  <TabsTrigger value="hours">Hours</TabsTrigger>
                  <TabsTrigger value="areas">Delivery areas</TabsTrigger>
                </TabsList>

                <TabsContent value="hours" className="pt-3">
                  <ToastForm action={setOpeningHoursAction.bind(null, b.id)} successMessage="Hours saved">
                    <div className="grid gap-1.5">
                      {DAYS.map((name, d) => {
                        const e = byDay(d);
                        return (
                          <div key={d} className="flex flex-wrap items-center gap-2 text-sm sm:gap-3">
                            <span className="eyebrow w-10">{name}</span>
                            <label className="flex w-20 items-center gap-1.5">
                              <input type="checkbox" name={`closed-${d}`} defaultChecked={e?.closed ?? false} className="size-4 accent-(--color-primary)" /> Closed
                            </label>
                            {/* type=time has a UA-enforced intrinsic width, so the pair wraps
                                to its own line on narrow screens instead of shrinking. */}
                            <div className="flex items-center gap-2 sm:gap-3">
                              <Input type="time" name={`open-${d}`} defaultValue={e?.open ?? "10:00"} className="w-28 font-mono" />
                              <span className="text-muted-foreground">–</span>
                              <Input type="time" name={`close-${d}`} defaultValue={e?.close ?? "23:00"} className="w-28 font-mono" />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <SubmitButton variant="outline" className="mt-3">Save hours</SubmitButton>
                  </ToastForm>
                </TabsContent>

                <TabsContent value="areas" className="pt-3">
                  <ul className="rounded-lg border divide-y text-sm mb-3">
                    {byGovernorate(areasByBranch[b.id] ?? []).map((a) => (
                      <li key={a.id} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2" data-testid="delivery-area">
                        <span className="min-w-36">
                          {a.nameEn}
                          <span className="block text-xs text-muted-foreground">{a.governorateId ? govName.get(a.governorateId) : `No ${govWord}`}{a.isActive ? "" : " · off"}</span>
                        </span>
                        <ToastForm action={updateAreaAction.bind(null, a.id)} successMessage="Area saved" className="flex flex-wrap items-center gap-1.5">
                          <Input name="deliveryFee" aria-label={`Fee for ${a.nameEn}`} defaultValue={a.deliveryFee} inputMode="decimal" className="h-8 w-20 font-mono" />
                          <Input name="minOrderAmount" aria-label={`Minimum for ${a.nameEn}`} defaultValue={a.minOrderAmount} inputMode="decimal" className="h-8 w-20 font-mono" />
                          <Input name="etaMinutes" aria-label={`ETA for ${a.nameEn}`} defaultValue={a.etaMinutes ?? ""} type="number" min={0} max={1440} placeholder="ETA" className="h-8 w-16" />
                          <select name="governorateId" aria-label={`${govWord} for ${a.nameEn}`} defaultValue={a.governorateId ?? ""} className="h-8 rounded-md border border-input bg-transparent px-2 text-xs">
                            <option value="">No {govWord}</option>
                            {governorates.map((g) => <option key={g.id} value={g.id}>{g.nameEn}</option>)}
                          </select>
                          <label className="flex items-center gap-1 text-xs"><input type="checkbox" name="isActive" defaultChecked={a.isActive} className="size-4" />On</label>
                          <SubmitButton variant="outline" size="sm">Save</SubmitButton>
                        </ToastForm>
                        <ConfirmActionButton
                          action={deleteAreaAction.bind(null, a.id)}
                          label="Delete"
                          size="sm"
                          variant="ghost"
                          title={`Delete "${a.nameEn}"?`}
                          description="Customers in this area will no longer see delivery for this branch."
                          successMessage="Area deleted"
                        />
                      </li>
                    ))}
                    {(areasByBranch[b.id] ?? []).length === 0 && (
                      <li className="px-3 py-2 text-muted-foreground">No delivery areas yet — add one below.</li>
                    )}
                  </ul>
                  <ToastForm action={addAreaAction.bind(null, b.id)} successMessage="Area added" className="flex flex-wrap items-end gap-2">
                    <Input name="nameEn" placeholder="Area (EN)" required className="w-36" />
                    <Input name="nameAr" placeholder="Area (AR)" dir="rtl" required className="w-36" />
                    <Input name="deliveryFee" type="number" step="0.01" placeholder="Fee" className="w-24" />
                    <Input name="minOrderAmount" type="number" step="0.01" placeholder="Min order" className="w-28" />
                    <Input name="etaMinutes" type="number" min={0} max={1440} placeholder="ETA (min)" className="w-24" />
                    <select name="governorateId" aria-label={govWord} defaultValue="" className="h-9 rounded-md border border-input bg-transparent px-2 text-sm">
                      <option value="">No {govWord}</option>
                      {governorates.map((g) => <option key={g.id} value={g.id}>{g.nameEn}</option>)}
                    </select>
                    <SubmitButton variant="outline" size="sm"><Plus className="size-4" />Add area</SubmitButton>
                  </ToastForm>

                  <details className="mt-4 rounded-lg border p-3">
                    <summary className="cursor-pointer text-sm font-semibold">Import from the {govWord} list</summary>
                    <p className="mt-2 text-xs text-muted-foreground">
                      Adds each chosen {govWord} and its main areas to this branch at the fee below. Areas this branch already has are left alone; edit any area&apos;s fee afterwards.
                    </p>
                    <ToastForm action={importAreasAction.bind(null, b.id)} successMessage="Areas imported" className="mt-3 grid gap-3">
                      <div className="grid grid-cols-2 gap-1.5 text-sm sm:grid-cols-3">
                        {defaults.map((g) => (
                          <label key={g.code} className="flex items-center gap-1.5">
                            <input type="checkbox" name="codes" value={g.code} className="size-4" />{g.en}
                            <span className="text-xs text-muted-foreground">({g.areas.length})</span>
                          </label>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-end gap-2">
                        <Input name="deliveryFee" inputMode="decimal" placeholder="Fee" required className="w-24" />
                        <Input name="minOrderAmount" inputMode="decimal" placeholder="Min order" className="w-28" />
                        <Input name="etaMinutes" type="number" min={0} max={1440} placeholder="ETA (min)" className="w-24" />
                        <SubmitButton variant="outline" size="sm">Import</SubmitButton>
                      </div>
                    </ToastForm>
                  </details>
                </TabsContent>
              </Tabs>
            </Card>
          );
        })}
      </div>
    </>
  );
}
