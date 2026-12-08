import { headers } from "next/headers";
import { Clock, MessageCircle } from "lucide-react";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { getOrderByToken } from "@/server/ordering/service";
import { getWhatsappNumber } from "@/server/tenancy/settings";
import { tenantRealtimeConfig } from "@/server/realtime/token";
import { listBranches, listDeliveryAreas } from "@/server/branches/service";
import { getVerticalTerms, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { buildOrderWhatsappMessage, whatsappChatLink } from "@/lib/whatsapp";
import { getI18n } from "@/lib/i18n/server";
import type { MessageKey } from "@/lib/i18n";
import { LanguageSwitch } from "@/app/_components/storefront/LanguageSwitch";
import { formatDayTime } from "@/lib/datetime";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { getSaleFiscalStatusByToken } from "@/server/fiscal/read-model";
import { isEtaActivated } from "@/server/fiscal/enqueue";
import { orderFiscalView } from "./order-fiscal";
import { orderPaymentLine } from "./order-payment";
import { StatusPoller } from "./StatusPoller";
import { OnlinePaymentPanel } from "./OnlinePaymentPanel";
import { orderDepositView } from "./order-deposit";
import { getOrderBalance } from "@/server/payments/deposits";
import { balanceDue } from "@/lib/deposit";
import { onlinePaymentState } from "./online-payment-state";
import { expireIfOverdue } from "@/server/payments/gateway/expiry";
import { paymentInFlight, paymentMayBeInProgress } from "@/server/payments/gateway/checkout";

const STEPS_DELIVERY = ["pending", "confirmed", "preparing", "ready", "out_for_delivery", "completed"];
const STEPS_PICKUP = ["pending", "confirmed", "preparing", "ready", "completed"];

export default async function OrderStatusPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const h = await headers();
  const slug = h.get("x-tenant-slug");
  const { t, tn, money, text, locale } = await getI18n();
  if (!slug) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6">
        <EmptyState title={t("common.notFound")} />
      </main>
    );
  }

  const tenant = await getRequestTenantBySlug(slug);
  let order = tenant ? await getOrderByToken(tenant.id, token) : null;
  // #49: expire an overdue unpaid online order on read (stock released, shown as expired).
  if (tenant && order && (await expireIfOverdue(tenant.id, order))) order = await getOrderByToken(tenant.id, token);
  if (!tenant || !order) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6">
        <EmptyState title={t("order.notFound")} />
      </main>
    );
  }

  // THE FISCAL GATE — the same thing `@/server/fiscal/enqueue`'s
  // `isFiscalEnabled` asserts: country EG AND ETA activation `active`. The
  // country half is spelled from the tenant row already in hand, so a non-EG
  // storefront issues no extra query at all (its page is unchanged in cost as
  // well as in bytes); only an EG tenant pays the activation read. An EG tenant
  // still onboarding with ETA shows no fiscal block — it files nothing.
  const fiscalEnabled = tenant.country === "EG" && (await isEtaActivated(tenant.id));
  const [whatsappNumber, branches, fiscal] = await Promise.all([
    getWhatsappNumber(tenant.id),
    listBranches(tenant.id),
    // Token-scoped: the link the customer is holding is the whole authorisation,
    // and this read delegates to the one both-families query with its four-rung
    // precedence rather than asking its own. Deliberately NOT `listSubmissions`
    // or `getSubmissionById` — those carry `lastError`, which may legitimately
    // name a deployment env key, and this page's audience is anyone the link
    // reached.
    fiscalEnabled ? getSaleFiscalStatusByToken(tenant.id, token) : null,
  ]);
  const fiscalView = orderFiscalView({ fiscalEnabled, fiscal });
  const branch = branches.find((b) => b.id === order.branchId) ?? null;
  const areas = order.fulfillmentType === "delivery" && order.deliveryAreaId
    ? await listDeliveryAreas(tenant.id, order.branchId)
    : [];
  const area = areas.find((a) => a.id === order.deliveryAreaId) ?? null;
  const eta = area?.etaMinutes ?? null;
  // The snapshot is the English name as it was at order time. An Arabic reader
  // gets the area's Arabic name when the area still exists and has one.
  const areaName = locale === "ar" ? area?.nameAr?.trim() || order.deliveryAreaNameSnapshot : order.deliveryAreaNameSnapshot;
  const steps = order.fulfillmentType === "delivery" ? STEPS_DELIVERY : STEPS_PICKUP;
  const onlinePayment = onlinePaymentState(order);
  // #232 review: the balance counts every tender received (the deposit and any part-payment at the till).
  const depositView = order.depositAmount !== null ? orderDepositView(order, [(await getOrderBalance(tenant.id, order.id)).paid]) : null;
  const currency = tenant.currency;
  const terms = getVerticalTerms(selectStorefrontTemplate(tenant.vertical as VerticalId));
  const statusLabels = Object.fromEntries(
    [...new Set([...steps, "rejected", "cancelled"])].map((s) => [s, t(`status.${s}` as MessageKey)]),
  );
  // The vertical's own wording for these two ("Being packed" for a shop).
  statusLabels.preparing = terms.statusPreparing[locale];
  statusLabels.ready = terms.statusReady[locale];

  return (
    <main className="min-h-screen bg-background px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-md">
        <header className="relative border-b border-border pb-5">
          <LanguageSwitch className="absolute end-0 top-0" />
          <div className="eyebrow text-muted-foreground">{tenant.name}</div>
          <h1 className="mt-1 font-display text-3xl font-extrabold tracking-tight text-ink">
            {t("order.title", { number: order.orderNumber })}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("order.placed", { when: formatDayTime(order.placedAt, tenant.timezone, locale) })}
          </p>
        </header>

        {order.scheduledFor && (
          <div className="mt-4 flex items-center gap-3 rounded-2xl border border-primary-ink/15 bg-primary/10 px-4 py-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary-ink">
              <Clock className="size-4" strokeWidth={1.75} />
            </span>
            <p className="text-sm font-semibold text-ink">
              {t("order.scheduledFor", { when: formatDayTime(order.scheduledFor, tenant.timezone, locale) })}
            </p>
          </div>
        )}

        {onlinePayment && (
          <OnlinePaymentPanel
            token={token}
            slug={slug}
            initialState={onlinePayment}
            dueLabel={order.paymentDueAt ? formatDayTime(order.paymentDueAt, tenant.timezone, locale) : null}
            initialInFlight={onlinePayment === "awaiting" ? await paymentInFlight(tenant.id, order.id) : false}
          />
        )}

        <StatusPoller
          token={token}
          slug={slug}
          initialStatus={order.status}
          steps={steps}
          terminal={["completed", "rejected", "cancelled"]}
          // #49 review: an online order is the shopper's to cancel only while no
          // payment is confirmed or possibly in progress (the server enforces it too).
          // #232 review: never once the store has confirmed money for it (the server refuses it too).
          cancellable={order.status === "pending" && (order.paymentStatus === "unpaid" || order.paymentStatus === "pending_verification")
            && (!onlinePayment || (onlinePayment === "awaiting" && !(await paymentMayBeInProgress(tenant.id, order.id, order.paymentDueAt))))}
          statusLabels={statusLabels}
          // Scoped to the tenant whose storefront host served this page — a
          // customer cannot ask to listen anywhere else.
          realtime={tenantRealtimeConfig(tenant.id)}
        />

        <section className="card-lift mt-6 rounded-2xl border border-border bg-card p-5">
          <div className="eyebrow text-muted-foreground">{t("order.receipt")}</div>
          <div className="mt-3 space-y-2">
            {order.items.map((it) => (
              <div key={it.id} className="flex justify-between gap-3 text-sm">
                <div>
                  <div className="text-ink">{it.quantity}× {text(it.nameEn, it.nameAr)}</div>
                  {it.selectedModifiers.length > 0 && (
                    <div className="text-xs text-muted-foreground">
                      {it.selectedModifiers.map((m) => text(m.optionNameEn, m.optionNameAr)).join(locale === "ar" ? "، " : ", ")}
                    </div>
                  )}
                </div>
                <span className="font-mono">{money(Number(it.lineTotal), currency)}</span>
              </div>
            ))}
          </div>
          <div className="mt-3 space-y-1.5 border-t border-border pt-3 text-sm text-muted-foreground">
            <div className="flex justify-between"><span>{t("order.subtotal")}</span><span className="font-mono">{money(Number(order.subtotal) + Number(order.paymentMethodDiscount), currency)}</span></div>
            <div className="flex justify-between"><span>{t("order.vat", { rate: Number(order.vatRateSnapshot) })}</span><span className="font-mono">{money(Number(order.vatAmount), currency)}</span></div>
            {order.serviceChargeAmount != null && Number(order.serviceChargeAmount) > 0 && (
              <div className="flex justify-between"><span>{t("order.serviceCharge")}</span><span className="font-mono">{money(Number(order.serviceChargeAmount), currency)}</span></div>
            )}
            {order.fulfillmentType === "delivery" && (
              <div className="flex justify-between"><span>{t("order.deliveryFee")}</span><span className="font-mono">{money(Number(order.deliveryFee), currency)}</span></div>
            )}
            {Number(order.paymentMethodDiscount) > 0 && (
              <div className="flex justify-between"><span>{t("order.methodDiscount")}</span><span className="font-mono">−{money(Number(order.paymentMethodDiscount), currency)}</span></div>
            )}
            {Number(order.paymentMethodFee) > 0 && (
              <div className="flex justify-between"><span>{t("order.methodFee")}</span><span className="font-mono">{money(Number(order.paymentMethodFee), currency)}</span></div>
            )}
            <div className="flex justify-between font-display font-bold text-ink">
              <span>{t("order.total")}</span><span className="font-mono">{money(Number(order.total), currency)}</span>
            </div>
            {depositView?.closedLabel && (
              <div className="flex justify-between text-ink" data-testid="deposit-closed">
                <span>{t(depositView.closedLabel)}</span>
                <span className="font-mono">{money(Number(depositView.deposit), currency)}</span>
              </div>
            )}
            {depositView && !depositView.closedLabel && (
              <>
                <div className="flex justify-between text-ink">
                  <span>{t(depositView.depositPaid ? "order.depositPaid" : "order.depositDue")}</span>
                  <span className="font-mono">{money(Number(depositView.deposit), currency)}</span>
                </div>
                <div className="flex justify-between font-semibold text-ink">
                  <span>{t(depositView.balancePaid ? "order.balancePaid" : depositView.balanceLabel)}</span>
                  <span className="font-mono">{money(Number(depositView.balancePaid ? balanceDue(order.total, [depositView.deposit]) : depositView.balance), currency)}</span>
                </div>
              </>
            )}
          </div>
        </section>

        {/*
          THE ETA BLOCK. Rendered only for an EG tenant — `fiscalView` is `null`
          for every other, so this whole section disappears and the page is
          byte-identical to the one that existed before ETA. The four states and
          the reasons behind them live in `./order-fiscal`, which is where they
          are tested; this is only their markup.

          SERVER-RENDERED, AND IT DOES NOT LIVE-UPDATE. `StatusPoller` next door
          polls `/api/orders/[token]/status` and sets its OWN state — it never
          calls `router.refresh()`, so nothing re-runs this server component
          short of a reload. That is left alone deliberately rather than fixed
          here: an online order is fiscalised by the reconciliation sweep 5-20
          minutes after payment (addendum §6), the poller stops as soon as the
          order reaches a terminal status, and no realtime event is published
          when a fiscal row is written — so there is no trigger to refresh ON,
          and inventing one would mean a new worker broadcast, a new event type
          and a refresh path — re-running this page's whole query set every few
          seconds to catch a change that usually lands after the poller has
          already stopped. The customer's reliable copy of the QR is the receipt
          email (Task 7); this block is what a revisit shows.
        */}
        {fiscalView && (
          <section className="card-lift mt-4 rounded-2xl border border-border bg-card p-5 text-sm">
            <div className="eyebrow text-muted-foreground">
              {fiscalView.kind === "invoice" || fiscalView.kind === "invoice-pending"
                ? t("order.taxInvoice")
                : t("order.taxReceipt")}
            </div>
            {fiscalView.kind === "receipt" && (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element -- a
                    rendered data: URL, which the image optimizer cannot take. */}
                <img
                  src={fiscalView.qrImageDataUrl}
                  alt={t("order.qrAlt")}
                  width={128}
                  height={128}
                  className="mx-auto mt-3 size-32"
                />
                {fiscalView.etaUuid && (
                  <p className="mt-2 break-all text-center text-xs text-muted-foreground">
                    {t("order.etaUuid", { uuid: fiscalView.etaUuid })}
                  </p>
                )}
              </>
            )}
            {fiscalView.kind === "invoice" && (
              <p className="mt-1.5 break-all text-ink">{t("order.etaNumber", { number: fiscalView.etaLongId })}</p>
            )}
            {/* THE FALLBACK IS `else`-SHAPED, not a third equality test, and
                that is what makes it total. The two branches above are the
                states that have something to SHOW (a QR, a number); everything
                else is "filed, nothing to print yet" — which is true of both
                pending kinds today and would be true of any kind added to
                `orderFiscalView` tomorrow. Enumerating `receipt-pending` and
                `invoice-pending` by name instead would leave a future kind
                rendering an eyebrow over an empty box, which reads to the
                customer as a broken page rather than as a pending document.
                Degrading to the honest pending line costs nothing and cannot
                be wrong. */}
            {fiscalView.kind !== "receipt" && fiscalView.kind !== "invoice" && (
              <p className="mt-1.5 text-muted-foreground">
                {fiscalView.kind === "invoice-pending"
                  ? t("order.invoicePending")
                  : t("order.receiptPending")}
              </p>
            )}
          </section>
        )}

        <section className="card-lift mt-4 rounded-2xl border border-border bg-card p-5 text-sm">
          <div className="eyebrow text-muted-foreground">
            {order.fulfillmentType === "delivery" ? t("order.delivery") : t("order.pickup")}
          </div>
          {order.fulfillmentType === "delivery" ? (
            <p className="mt-1.5 text-ink">
              {areaName}
              {eta ? ` · ${t("time.approx", { duration: tn("time.minutes", eta) })}` : ""}
              {order.deliveryAddressText && <><br /><span className="text-muted-foreground">{order.deliveryAddressText}</span></>}
            </p>
          ) : (
            <p className="mt-1.5 text-ink">
              {branch?.name ?? t("order.branch")}
              {branch?.address && <><br /><span className="text-muted-foreground">{branch.address}</span></>}
            </p>
          )}
          <p className="mt-2 text-muted-foreground">{orderPaymentLine({ t }, order)}</p>
        </section>

        {whatsappNumber && (
          <a
            href={whatsappChatLink(
              whatsappNumber,
              buildOrderWhatsappMessage({
                orderNumber: order.orderNumber,
                fulfillmentType: order.fulfillmentType,
                items: order.items.map((it) => ({ quantity: it.quantity, nameEn: it.nameEn, nameAr: it.nameAr })),
                total: Number(order.total).toFixed(2),
              }, { t, tn, text }),
            )}
            target="_blank"
            rel="noopener noreferrer"
            className="card-lift mt-5 inline-flex items-center gap-2 rounded-full bg-[#25D366] px-5 py-2.5 text-sm font-semibold text-white transition-all hover:brightness-95 active:scale-[0.98]"
          >
            <MessageCircle className="size-4" strokeWidth={2} />
            {t("order.sendWhatsapp")}
          </a>
        )}
      </div>
    </main>
  );
}
