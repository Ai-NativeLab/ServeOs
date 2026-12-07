"use client";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { loadCart, clearCart, cartSubtotal, lineName, type Cart } from "../_components/cart";
import { rememberOrder } from "../_components/recent-orders";
import { submitCheckoutOrder } from "./submit-order";
import { useI18n } from "@/lib/i18n/client";
import { apiErrorMessage } from "@/lib/i18n/api-errors";
import { paymentMethodLabel } from "@/lib/i18n/payment-method";
import { computeCheckoutTotals, type CheckoutPricing } from "@/lib/order-totals";
import type { PromotionRule } from "@/lib/promotion-rules";
import type { CouponRejection } from "@/lib/promotions";
import { checkCouponAction, checkoutOffersAction } from "./coupon-actions";
import { isValidCustomerPhone, getPhoneFormatHint } from "@/lib/phone";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { checkoutEmailError, checkoutEmailPayload } from "./checkout-email";
import { prepareReceiptImage } from "./receipt-image";
import { groupAreas, OTHER_AREAS, type CheckoutArea } from "./area-choice";
import { createMissedCapture, sendMissedSnapshot, type MissedSnapshot } from "./missed-capture";
import { CHECKOUT_TOKEN_RENEW_EVERY_MS, renewCheckoutToken } from "./checkout-session";
import { checkoutStoragePolicy } from "./restore/restored-checkout";
import {
  resolveCheckoutFields, validateCheckoutAnswers, checkoutFieldLabel, taxReceiptEmail, COLUMN_FIELDS,
  type ResolvedCheckoutField, type CheckoutFieldKey,
} from "@/lib/checkout-fields";

export type SlotOption = { iso: string; label: string; day: "Today" | "Tomorrow" };
type Area = CheckoutArea;

const CUSTOMER_KEY = "serveos.customer";
type SavedCustomer = { name: string; phone: string; address: string; email: string };

function loadCustomer(): SavedCustomer {
  try {
    const raw = window.localStorage.getItem(CUSTOMER_KEY);
    // `email` is read with a fallback rather than trusted: this key predates
    // the field, so an existing browser has a two-field object in it.
    const saved = raw ? (JSON.parse(raw) as Partial<SavedCustomer>) : {};
    return { name: saved.name ?? "", phone: saved.phone ?? "", address: saved.address ?? "", email: saved.email ?? "" };
  } catch {
    return { name: "", phone: "", address: "", email: "" };
  }
}

export type OfflineMethodOption = {
  type: string;
  label: string;
  /** The number / address to pay to; for a bank transfer, the account number or IBAN. */
  payToDetail: string | null;
  /** Bank transfer only. */
  bankName?: string | null;
  accountHolder?: string | null;
};

export function CheckoutForm({
  slug, branchId, branchName, pricing, currency, openNow, slots, methods,
  country = "EG",
  initialName = "", initialPhone = "", initialAddress = "", initialEmail = "",
  fiscalEnabled = false,
  customer = null,
  initialCart,
  initialPayMethod = "cash",
  rxProductIds = [],
  promotionRules = [],
  timeZone = "UTC",
  checkoutFields,
  initialAreas,
  whatsappFollowUp = false,
  checkoutToken = null,
  restoreToken = null,
}: {
  slug: string;
  branchId: string;
  branchName: string;
  pricing: CheckoutPricing;
  currency: string;
  openNow: boolean;
  slots: SlotOption[];
  methods: OfflineMethodOption[];
  country?: string;
  initialName?: string;
  initialPhone?: string;
  initialAddress?: string;
  initialEmail?: string;
  /** EG AND ETA activation `active`. Only then is the tax-receipt email field
   *  shown or sent — every other tenant's checkout is what it was before ETA. */
  fiscalEnabled?: boolean;
  customer?: { id: string; name: string; email: string } | null;
  /** Test seam only: production hydrates the cart from localStorage inside the
   *  form (see the sync effect below). Passing it from the server is impossible
   *  — the cart lives in the browser. */
  initialCart?: Cart;
  /** Test seam only: the payment method is otherwise chosen in the form. */
  initialPayMethod?: string;
  /** Server-authoritative prescription-only product ids (#185): a cart line
   *  persisted before `requiresPrescription` existed carries no flag, so the
   *  line alone cannot be trusted to decide whether the upload field renders. */
  rxProductIds?: string[];
  /** The automatic offers live for this branch on the web channel (#225).
   *  Coupons are never served here — a code is looked up when entered. */
  promotionRules?: PromotionRule[];
  /** The tenant's timezone: happy-hour windows are judged in it. */
  timeZone?: string;
  /** The store's checkout fields (G4, #226), every one, in render order.
   *  Absent = the built-in defaults (name, phone, notes). */
  checkoutFields?: ResolvedCheckoutField[];
  /** Test seam only: production fetches the branch's areas after mount. */
  initialAreas?: CheckoutArea[];
  /** The store has a connected WhatsApp number (G5, #228): offer the follow-up consent box. */
  whatsappFollowUp?: boolean;
  /** Signed by the server for this page (G5 review): names the store and this checkout session. Null = no capture. */
  checkoutToken?: string | null;
  /** Set when the page was opened from a missed order's cart link; the cart and details then came with the page. */
  restoreToken?: string | null;
}) {
  const { t, tn, money, text, locale } = useI18n();
  const [cart, setCart] = useState<Cart>(() => initialCart ?? { branchId: null, lines: [] });
  const [fulfillment, setFulfillment] = useState<"pickup" | "delivery">("delivery");
  const [when, setWhen] = useState<"asap" | "scheduled">(openNow ? "asap" : "scheduled");
  const [slotIso, setSlotIso] = useState<string>(slots[0]?.iso ?? "");
  const [slotDay, setSlotDay] = useState<"Today" | "Tomorrow">(slots[0]?.day ?? "Today");
  const [areas, setAreas] = useState<Area[]>(initialAreas ?? []);
  const [areaId, setAreaId] = useState("");
  // Governorate, then area (#226) — only when the store has grouped its areas.
  const [governorateId, setGovernorateId] = useState("");
  const areaGroups = useMemo(() => groupAreas(areas), [areas]);
  const [name, setName] = useState(initialName);
  const [phone, setPhone] = useState(initialPhone);
  const [address, setAddress] = useState(initialAddress);
  const [email, setEmail] = useState(initialEmail);
  const [notes, setNotes] = useState("");
  // The store's field registry: which inputs render, in what order, and the
  // rules the server will apply. Answers to non-column fields live in `extra`.
  const fields = useMemo(
    () => (checkoutFields ?? resolveCheckoutFields([], country)).filter((f) => f.active),
    [checkoutFields, country],
  );
  const [extra, setExtra] = useState<Partial<Record<CheckoutFieldKey, string>>>({});
  // Missed orders (G5, #228): when the page may send a snapshot, and the
  // shopper's WhatsApp consent. A page opened from a cart link leaves this
  // browser's storage alone (review fix).
  const capture = useMemo(() => createMissedCapture<MissedSnapshot>((snap, beacon) => sendMissedSnapshot(snap, { beacon })), []);
  const storage = checkoutStoragePolicy(restoreToken !== null);
  const [whatsappConsent, setWhatsappConsent] = useState(false);
  // The store's email field doubles as the tax-receipt input ONLY when the
  // merchant designated it so (spec §2); a relabelled one is just a contact field.
  const registryEmail = taxReceiptEmail(fields, {}, undefined).source === "registry";
  const [payMethod, setPayMethod] = useState<string>(initialPayMethod);
  const [payRef, setPayRef] = useState("");
  // Payment receipt (optional): the prepared file, its preview, and the id an
  // earlier submit already uploaded it under — so a retry does not upload it
  // twice. `proofReplacesId` is an upload the shopper has since swapped out;
  // the next upload names it so the server can delete the orphaned file.
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [proofPreview, setProofPreview] = useState<string | null>(null);
  const [proofUploadedId, setProofUploadedId] = useState<string | null>(null);
  const [proofReplacesId, setProofReplacesId] = useState<string | null>(null);
  const [proofError, setProofError] = useState<string | null>(null);
  const [proofPreparing, setProofPreparing] = useState(false);

  /** Drops the attached receipt; an already-uploaded one becomes "replaced". */
  function clearProof() {
    setProofFile(null);
    setProofPreview(null);
    setProofReplacesId((prev) => proofUploadedId ?? prev);
    setProofUploadedId(null);
    setProofError(null);
  }
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // The checkout token (G6 review fix): two hours, bound to this browser's
  // cookie, renewed silently while the page stays open.
  const [sessionToken, setSessionToken] = useState<string | null>(checkoutToken);
  const sessionTokenRef = useRef(sessionToken);
  useEffect(() => { sessionTokenRef.current = sessionToken; }, [sessionToken]);
  useEffect(() => {
    if (checkoutToken === null) return; // this deployment signs no tokens
    const renew = () => {
      void renewCheckoutToken(slug, sessionTokenRef.current).then((next) => { if (next) setSessionToken(next); });
    };
    const timer = window.setInterval(renew, CHECKOUT_TOKEN_RENEW_EVERY_MS);
    const onVisible = () => { if (document.visibilityState === "visible") renew(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [checkoutToken, slug]);
  // Order protection (G6, #236): the masked number a WhatsApp code went to
  // when the store asks for one, and the code the shopper types.
  const [codeAsk, setCodeAsk] = useState<{ phone: string; sentTo: string } | null>(null);
  const [phoneCode, setPhoneCode] = useState("");
  // The bot check's honeypot (G6, #236): off-screen, never focused by a
  // person, so only a script that fills every input sends a value.
  const honeypotRef = useRef<HTMLInputElement>(null);
  // A code belongs to the number it was sent to: editing the phone drops the box.
  const codeSentTo = codeAsk && codeAsk.phone === phone ? codeAsk.sentTo : null;

  // Promotions (#225): automatic offers from the page, plus the one coupon
  // the shopper applied. Totals come from the same evaluator placeOrder runs.
  const [offers, setOffers] = useState<PromotionRule[]>(promotionRules);
  const [couponInput, setCouponInput] = useState("");
  const [couponRule, setCouponRule] = useState<PromotionRule | null>(null);
  const [couponError, setCouponError] = useState<string | null>(null);
  const [couponBusy, setCouponBusy] = useState(false);
  // The clock offers are judged against; refreshed each minute so a happy
  // hour that starts or ends while the page is open is reflected.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Rx prescription upload state
  const [rxFile, setRxFile] = useState<File | null>(null);
  const [rxPreview, setRxPreview] = useState<string | null>(null);
  const [rxUploadedId, setRxUploadedId] = useState<string | null>(null);
  const [rxError, setRxError] = useState<string | null>(null);

  useEffect(() => {
    const sync = () => setCart(loadCart());
    if (!initialCart) sync();
    if (!storage.readSavedDetails) return;
    const saved = loadCustomer();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrating client-only saved customer details after mount
    setName((prev) => prev || saved.name);
    setPhone((prev) => prev || saved.phone);
    setAddress((prev) => prev || saved.address);
    setEmail((prev) => prev || saved.email);
    window.addEventListener("serveos-cart-changed", sync);
    return () => window.removeEventListener("serveos-cart-changed", sync);
  }, [initialCart, storage.readSavedDetails]);

  useEffect(() => {
    if (initialAreas) return;
    fetch(`/api/delivery-areas?slug=${encodeURIComponent(slug)}&branch=${branchId}`)
      .then((r) => r.json())
      .then((d) => Array.isArray(d) && setAreas(d))
      .catch(() => {});
  }, [slug, branchId, initialAreas]);

  const rxIds = useMemo(() => new Set(rxProductIds), [rxProductIds]);
  const hasRxLine = cart.lines.some((l) => l.requiresPrescription || rxIds.has(l.productId));
  const subtotal = cartSubtotal(cart.lines);
  const area = useMemo(() => areas.find((a) => a.id === areaId), [areas, areaId]);
  const deliveryFee = fulfillment === "delivery" && area ? Number(area.deliveryFee) : 0;
  const totals = computeCheckoutTotals({
    pricing,
    lines: cart.lines.map((l) => ({ productId: l.productId, unitPrice: l.unitPrice, quantity: l.quantity })),
    rules: couponRule ? [...offers, couponRule] : offers,
    context: { now, timeZone, channel: "web", branchId, deliveryFee, couponCode: couponRule?.code ?? null },
  });
  const promo = totals.promotions;
  const couponReasonMessage = (reason: CouponRejection | "too_many_attempts", minSubtotal?: number): string =>
    reason === "minimum_not_met"
      ? t("checkout.couponMinimum", { amount: money(Math.max(0, (minSubtotal ?? 0) - promo.merchandiseSubtotal), currency) })
      : t(`apiError.coupon_${reason}`);
  const couponOutcome = promo.coupon;
  // What the order POST carries: the coupon the evaluator accepted and the
  // discount on screen. Kept in a ref so the click handler reads the values
  // of the render the shopper is looking at.
  const couponToSend = couponOutcome?.status === "applied" ? couponOutcome.code : undefined;
  const promotionIdsShown = promo.applied.map((a) => a.promotionId).join(",");
  const promotionSent = useRef<{ couponCode?: string; promotionIds: string[] }>({ promotionIds: [] });
  useEffect(() => {
    promotionSent.current = { couponCode: couponToSend, promotionIds: promotionIdsShown ? promotionIdsShown.split(",") : [] };
  }, [couponToSend, promotionIdsShown]);
  const couponRejectedMessage = couponOutcome?.status === "rejected"
    ? couponReasonMessage(couponOutcome.reason, couponOutcome.minSubtotal)
    : null;


  function removeCoupon() {
    setCouponRule(null);
    setCouponError(null);
  }

  async function applyCoupon() {
    const code = couponInput.trim();
    if (!code) return;
    setCouponBusy(true);
    setCouponError(null);
    try {
      const res = await checkCouponAction({ slug, branchId, code });
      if (res.ok) {
        setCouponRule(res.rule);
        setCouponInput("");
      } else {
        setCouponRule(null);
        setCouponError(couponReasonMessage(res.reason));
      }
    } catch {
      setCouponError(t("common.networkError"));
    } finally {
      setCouponBusy(false);
    }
  }
  const minShortfall =
    fulfillment === "delivery" && area && subtotal < Number(area.minOrderAmount)
      ? Number(area.minOrderAmount) - subtotal
      : 0;
  const defaultPlaceholder = (f: ResolvedCheckoutField): string => {
    if (f.kind === "phone") return getPhoneFormatHint(country, locale);
    if (f.kind === "email") return t("checkout.emailPlaceholder");
    if (f.kind === "national_address") return t("checkout.nationalAddressPlaceholder");
    return checkoutFieldLabel(f, locale);
  };
  const daySlots = slots.filter((s) => s.day === slotDay);
  const hasTomorrow = slots.some((s) => s.day === "Tomorrow");
  const branchMismatch = cart.lines.length > 0 && cart.branchId !== null && cart.branchId !== branchId;
  const selectedMethod = methods.find((m) => m.type === payMethod) ?? null;
  const missingPaymentRef = selectedMethod !== null && !payRef.trim();

  const phoneValid = isValidCustomerPhone(phone, country);
  const snapshot = (reason: MissedSnapshot["reason"], reasonDetail?: string): MissedSnapshot => ({
    checkoutToken: sessionToken ?? "", branchId, reason, reasonDetail, customerName: name, customerPhone: phone, whatsappConsent,
    // Ids and quantities only: the server names and prices the cart from the catalogue.
    lines: cart.lines.map((l) => ({
      productId: l.productId, variantId: l.variantId, quantity: l.quantity, selectedOptionIds: l.selectedOptionIds, dimensions: l.dimensions,
    })),
    formValues: {
      fulfillmentType: fulfillment, areaId: fulfillment === "delivery" ? areaId || null : null,
      areaName: null,
      addressText: fulfillment === "delivery" ? address : null, notes, paymentMethod: payMethod,
      paymentReference: selectedMethod ? payRef.trim() || null : null,
      answers: Object.entries(extra).filter(([, v]) => v?.trim()).map(([key, value]) => ({ key, labelEn: key, labelAr: key, value: value! })),
    },
    source: { locale, path: "/checkout", referrerHost: referrerHost() },
  });
  // Abandonment (spec §2): once the phone is valid, a snapshot 20 s after the
  // shopper stops typing, and one more when the page goes away. Never without
  // a valid phone or a checkout token; never once submit has started, never
  // after the order was placed (`capture`, review fix).
  const canCapture = sessionToken !== null && phoneValid && cart.lines.length > 0;
  const snapshotRef = useRef<(() => MissedSnapshot) | null>(null);
  useEffect(() => {
    snapshotRef.current = canCapture ? () => snapshot("abandoned") : null;
  });
  const snapshotKey = JSON.stringify([name, phone, extra, address, notes, areaId, fulfillment, payMethod, payRef, whatsappConsent, cart.lines.length, subtotal]);
  useEffect(() => {
    if (!canCapture) {
      capture.cancel();
      return;
    }
    capture.changed(() => snapshotRef.current!());
  }, [snapshotKey, canCapture, capture]);
  useEffect(() => {
    const onHide = () => {
      if (snapshotRef.current) capture.pageHidden(snapshotRef.current);
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
    };
  }, [capture]);
  useEffect(() => () => capture.cancel(), [capture]);

  /** A pre-check refused the submit: show why, and keep the attempt when the phone is valid. */
  function refuse(message: string, detail: string) {
    setError(message);
    if (canCapture) capture.refused(snapshot("validation_failed", detail));
  }

  async function submit(opts: { resendCode?: boolean } = {}) {
    setError(null);
    if (hasRxLine && !customer) {
      refuse(t("checkout.errSignInForRx"), "rx_sign_in");
      return;
    }
    if (hasRxLine && !rxFile && !rxUploadedId) {
      refuse(t("checkout.errUploadRx"), "rx_upload");
      return;
    }
    if (fulfillment === "delivery" && (!areaId || !address.trim())) {
      refuse(t("checkout.errAreaAddress"), "area_address");
      return;
    }
    if (when === "scheduled" && !slotIso) {
      refuse(t("checkout.errPickTime"), "pick_time");
      return;
    }
    // Stale-slot pre-check (spec §3): if the picked slot slipped under the
    // 30-min lead while the customer dawdled, prompt a re-pick before the
    // server would 422 anyway.
    if (when === "scheduled" && new Date(slotIso).getTime() < Date.now() + 30 * 60_000) {
      setSlotIso("");
      setError(t("checkout.errSlotGone"));
      return;
    }
    if (!isValidCustomerPhone(phone, country)) {
      setError(t(country === "SA" ? "checkout.errPhoneSA" : "checkout.errPhoneEG"));
      return;
    }
    if (missingPaymentRef) {
      refuse(t("checkout.errPaymentRef"), "payment_reference");
      return;
    }
    // A PRE-CHECK, exactly like the stale-slot one above, and for the same
    // reason: `placeOrder` refuses a malformed address too, but its
    // `OrderValidationError` renders as the generic "please review your cart" —
    // which for a mistyped email points the customer at the wrong field
    // entirely. The server check stays (this route is public and the form is
    // not the only caller); this one is what makes the message actionable.
    // The store's own fields, judged by the rules the server applies (#226).
    const checked = validateCheckoutAnswers(fields, { ...extra, name, phone, notes }, country);
    if (!checked.ok) {
      const label = checkoutFieldLabel(fields.find((f) => f.key === checked.key)!, locale);
      refuse(t(checked.reason === "required" ? "checkout.fieldRequired" : "checkout.fieldInvalid", { field: label }), `field_${checked.reason}:${checked.key}`);
      return;
    }
    const emailError = registryEmail ? null : checkoutEmailError(fiscalEnabled, email);
    if (emailError) {
      refuse(t("checkout.emailInvalid"), "email_invalid");
      return;
    }
    setSubmitting(true);
    // From here the order request carries the attempt: the pending snapshot
    // and the page-leave beacon are stopped (review fix).
    capture.submitStarted();
    try {
      // The upload's id is threaded through as a local value inside
      // submitCheckoutOrder — state set here would not reach this submit's
      // POST body (#187 review).
      const outcome = await submitCheckoutOrder({
        rxFile: hasRxLine ? rxFile : null,
        rxUploadedId,
        // Only an offline method has a receipt; cash on delivery sends none.
        proofFile: selectedMethod ? proofFile : null,
        proofUploadedId: selectedMethod ? proofUploadedId : null,
        proofReplacesId,
        body: {
          slug, branchId, fulfillmentType: fulfillment,
          // The language this order was placed in: the server answers refusals
          // in it and records it on the order (R1).
          locale,
          customerName: name, customerPhone: phone,
          notes: fields.some((f) => f.key === "notes") ? notes : undefined,
          checkoutFields: Object.fromEntries(
            fields.filter((f) => !COLUMN_FIELDS.has(f.key)).map((f) => [f.key, extra[f.key] ?? ""]),
          ),
          // The tax-receipt address (spec §2): the store's email field when the
          // merchant designated it the receipt email, else the fixed receipt input.
          ...checkoutEmailPayload(fiscalEnabled, taxReceiptEmail(fields, extra, email).value ?? ""),
          areaId: fulfillment === "delivery" ? areaId : undefined,
          addressText: fulfillment === "delivery" ? address : undefined,
          scheduledFor: when === "scheduled" ? slotIso : undefined,
          paymentMethod: payMethod,
          paymentReference: selectedMethod ? payRef.trim() : undefined,
          // Only a coupon the evaluator accepted is sent; the discount shown is
          // sent too, and the server refuses rather than charge a different one.
          couponCode: promotionSent.current.couponCode,
          expectedPromotionIds: promotionSent.current.promotionIds,
          // Missed orders (G5, #228): the server keeps a refused attempt under
          // this page's checkout token, and closes the shopper's missed orders
          // once the order is placed; a cart link's record becomes converted.
          checkoutToken: sessionToken ?? undefined,
          whatsappConsent,
          restoreToken: restoreToken ?? undefined,
          missedFormValues: snapshot("refused").formValues,
          // Order protection (G6, #236): the code the shopper typed, or a resend.
          phoneCode: codeSentTo !== null && !opts.resendCode && phoneCode.trim() ? phoneCode.trim() : undefined,
          resendPhoneCode: opts.resendCode ? true : undefined,
          trap: honeypotRef.current?.value || undefined,
          lines: cart.lines.map((l) => ({
            productId: l.productId, variantId: l.variantId, quantity: l.quantity, selectedOptionIds: l.selectedOptionIds,
            dimensions: l.dimensions,
          })),
        },
      });
      if (outcome.kind === "upload_failed") {
        // Worded from the dictionary by the upload's error code, so it is in
        // the shopper's language whatever the route answered in.
        setError(apiErrorMessage({ t, locale }, outcome, "checkout.rxUploadFailed"));
        setSubmitting(false);
        capture.submitFailed();
        return;
      }
      if (outcome.kind === "proof_upload_failed") {
        // The upload route answers in the shopper's language already; a
        // refusal that never reached it (the platform's own size limit) is
        // worded here by its code.
        setProofError(outcome.error ?? t(outcome.code === "too_large" ? "checkout.proofTooLarge" : "checkout.proofUploadFailed"));
        setSubmitting(false);
        capture.submitFailed();
        return;
      }
      // Remember a fresh upload so a retry after a non-Rx refusal reuses it.
      if (outcome.prescriptionId) setRxUploadedId(outcome.prescriptionId);
      if (outcome.paymentProofId) {
        setProofUploadedId(outcome.paymentProofId);
        setProofReplacesId(null);
      }
      const { data } = outcome;
      if (!outcome.ok) {
        if (data.code?.startsWith("coupon_")) {
          setCouponRule(null);
          setCouponError(apiErrorMessage({ t, locale }, data));
        } else if (data.code === "promotion_changed") {
          // Re-read the live offers so the page shows what placement will charge.
          setOffers(await checkoutOffersAction({ slug, branchId }).catch(() => offers));
          setNow(new Date());
          setError(t("checkout.promotionChanged"));
        } else if (data.code === "out_of_stock") {
          setError(t("checkout.errOutOfStock", { error: apiErrorMessage({ t, locale }, data) }));
        } else if (data.code === "phone_confirmation_required") {
          // Not a refusal: the store sent a code to the phone on WhatsApp.
          setCodeAsk({ phone, sentTo: data.sentTo ?? "" });
          setPhoneCode("");
        } else if (data.code === "order_retry_later") {
          // The bot check's time floor or hidden field tripped (review fix):
          // nothing the shopper typed is lost; they place it again in a moment.
          // A browser that filled the hidden field gets it cleared for the retry.
          if (honeypotRef.current) honeypotRef.current.value = "";
          setError(t("checkout.tryAgainMoment"));
        } else if (data.code === "checkout_session_expired" && checkoutToken !== null) {
          // This page's session is used up or gone (G6 review fix): start a
          // new one, keep everything the shopper typed, and ask them to try
          // again in a moment (a new session's time floor starts now).
          const next = await renewCheckoutToken(slug, sessionTokenRef.current, true);
          if (next) setSessionToken(next);
          setCodeAsk(null);
          setError(next ? t("checkout.tryAgainMoment") : apiErrorMessage({ t, locale }, data));
        } else if (data.code === "phone_code_locked" || data.code === "phone_code_rate_limited" || data.code === "phone_code_send_failed") {
          setCodeAsk(null);
          setError(apiErrorMessage({ t, locale }, data));
        } else if (data.code === "rx_required") {
          // The server judged this basket prescription-gated. Drop a consumed
          // upload id so the field re-arms for a fresh photo (#185).
          setRxUploadedId(null);
          setError(apiErrorMessage({ t, locale }, data, "checkout.errUploadRx"));
        } else {
          setError(apiErrorMessage({ t, locale }, data));
        }
        setSubmitting(false);
        capture.submitFailed();
        return;
      }
      capture.placed();
      // A page opened from a cart link does not remember the shopper on this device.
      if (storage.saveDetailsAfterOrder) {
        try {
          window.localStorage.setItem(CUSTOMER_KEY, JSON.stringify({ name, phone, address, email }));
        } catch { /* best-effort */ }
      }
      // A 201 from /api/orders always carries both (placeOrder's result).
      const placed = data as { statusToken: string; orderNumber: number };
      rememberOrder({
        token: placed.statusToken, orderNumber: placed.orderNumber,
        placedAt: new Date().toISOString(), status: "pending",
      });
      if (storage.clearDeviceCartAfterOrder) clearCart();
      window.location.href = `/order/${placed.statusToken}`;
    } catch {
      setError(t("common.networkError"));
      setSubmitting(false);
      capture.submitFailed();
    }
  }

  if (cart.lines.length === 0) {
    return <p className="mt-6 text-sm text-muted-foreground">{t("checkout.cartEmpty")}</p>;
  }

  if (branchMismatch) {
    return (
      <div className="card-lift mt-6 rounded-2xl border border-border bg-card p-5">
        <p className="text-sm text-ink">
          {t("checkout.branchMismatch", { branch: branchName })}
        </p>
        <a
          href={`/checkout?slug=${encodeURIComponent(slug)}&branch=${cart.branchId}`}
          className="mt-4 inline-flex rounded-full bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary/90 active:scale-[0.98]"
        >
          {t("checkout.continueWithCartBranch")}
        </a>
      </div>
    );
  }

  // py-3 (was py-2) brings these radio-style toggle rows up to the 44px tap-target minimum.
  const segment = (active: boolean) =>
    `flex-1 rounded-full px-4 py-3 text-sm font-semibold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
      active ? "bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:text-ink"
    }`;

  return (
    <div className="mt-6 space-y-6">
      <div className="flex gap-1 rounded-full bg-muted p-1">
        {(["delivery", "pickup"] as const).map((f) => (
          <button key={f} type="button" onClick={() => setFulfillment(f)} className={`${segment(fulfillment === f)} capitalize`}>
            {t(f === "delivery" ? "checkout.delivery" : "checkout.pickup")}
          </button>
        ))}
      </div>

      <div>
        <div className="eyebrow text-muted-foreground">{t("checkout.when")}</div>
        <div className="mt-2 flex gap-1 rounded-full bg-muted p-1">
          <button type="button" disabled={!openNow} onClick={() => setWhen("asap")} className={segment(when === "asap")}>
            {t(openNow ? "checkout.asap" : "checkout.asapClosed")}
          </button>
          <button type="button" disabled={slots.length === 0} onClick={() => setWhen("scheduled")} className={segment(when === "scheduled")}>
            {t("checkout.schedule")}
          </button>
        </div>
        {when === "scheduled" && slots.length > 0 && (
          <div className="mt-3">
            {hasTomorrow && (
              <div className="inline-flex gap-1 rounded-full bg-muted p-1">
                {(["Today", "Tomorrow"] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setSlotDay(d)}
                    className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                      slotDay === d ? "bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:text-ink"
                    }`}
                  >
                    {t(d === "Today" ? "checkout.today" : "checkout.tomorrow")}
                  </button>
                ))}
              </div>
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              {daySlots.map((s) => (
                <button
                  key={s.iso}
                  type="button"
                  data-testid="slot"
                  onClick={() => setSlotIso(s.iso)}
                  className={`rounded-full border px-3 py-1.5 font-mono text-xs font-medium transition-colors ${
                    slotIso === s.iso
                      ? "border-primary-ink bg-primary text-primary-foreground"
                      : "border-border bg-card text-ink hover:border-primary-ink/40"
                  }`}
                >
                  {s.label.split(" ")[1]}
                </button>
              ))}
              {daySlots.length === 0 && <p className="text-sm text-muted-foreground">{t(slotDay === "Today" ? "checkout.noTimesToday" : "checkout.noTimesTomorrow")}</p>}
            </div>
          </div>
        )}
        {when === "scheduled" && slots.length === 0 && (
          <p className="mt-2 text-sm text-muted-foreground">{t("checkout.noSlots")}</p>
        )}
      </div>

      {hasRxLine && !customer && (
        <div className="card-lift rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4">
          <div className="flex items-start gap-3">
            <span className="text-xl">📋</span>
            <div>
              <h4 className="text-sm font-semibold text-ink">{t("checkout.rxRequiredTitle")}</h4>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("checkout.rxSignInBody")}
              </p>
              <a
                href={`/account?next=${encodeURIComponent(`/checkout?slug=${slug}&branch=${branchId}`)}`}
                className="mt-3 inline-flex items-center rounded-full bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary/90"
              >
                {t("checkout.rxSignInCta")}
              </a>
            </div>
          </div>
        </div>
      )}

      {hasRxLine && customer && (
        <div className="card-lift space-y-3 rounded-2xl border border-border bg-card p-4">
          <div>
            <div className="flex items-center justify-between">
              <Label htmlFor="co-prescription" className="text-sm font-semibold text-ink">
                {t("checkout.rxUploadLabel")}
              </Label>
              <span className="rounded-full bg-status-pending/20 px-2 py-0.5 text-[10px] font-medium text-status-pending-fg">
                {t("checkout.rxRequiredBadge")}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {t("checkout.rxUploadHelp")}
            </p>
          </div>

          {rxFile ? (
            <div className="flex items-center justify-between rounded-xl border border-border bg-muted/30 p-3">
              <div className="flex items-center gap-3 overflow-hidden">
                {rxPreview ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={rxPreview} alt={t("checkout.rxPreviewAlt")} className="size-12 rounded-lg object-cover" />
                ) : (
                  <div className="grid size-12 place-items-center rounded-lg bg-muted text-lg">📄</div>
                )}
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-ink">{rxFile.name}</p>
                  <p className="text-[11px] text-muted-foreground">{t("checkout.fileSizeMb", { size: (rxFile.size / 1024 / 1024).toFixed(2) })}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setRxFile(null);
                  setRxPreview(null);
                  setRxUploadedId(null);
                }}
                className="text-xs font-medium text-destructive hover:underline"
              >
                {t("common.remove")}
              </button>
            </div>
          ) : (
            <div>
              <input
                id="co-prescription"
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                className="hidden"
                onChange={(e) => {
                  setRxError(null);
                  const f = e.target.files?.[0];
                  if (!f) return;
                  const allowed = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
                  if (!allowed.includes(f.type)) {
                    setRxError(t("checkout.rxBadType"));
                    return;
                  }
                  if (f.size > 8 * 1024 * 1024) {
                    setRxError(t("checkout.rxTooLarge"));
                    return;
                  }
                  setRxFile(f);
                  if (f.type.startsWith("image/")) {
                    setRxPreview(URL.createObjectURL(f));
                  } else {
                    setRxPreview(null);
                  }
                }}
              />
              <label
                htmlFor="co-prescription"
                className="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/20 p-4 text-center transition-colors hover:border-primary-ink/50 hover:bg-muted/40"
              >
                <span className="text-xl">📎</span>
                <span className="mt-1 text-xs font-semibold text-ink">{t("checkout.rxClickToUpload")}</span>
                <span className="text-[11px] text-muted-foreground">{t("checkout.rxFormats")}</span>
              </label>
            </div>
          )}
          {rxError && <p className="text-xs text-destructive">{rxError}</p>}
        </div>
      )}

      <div className="card-lift space-y-3 rounded-2xl border border-border bg-card p-4">
        {fields.map((f) => (
          <Fragment key={f.key}>
          <FieldInput
            field={f}
            label={checkoutFieldLabel(f, locale)}
            placeholder={(locale === "ar" ? f.placeholderAr : f.placeholderEn) ?? defaultPlaceholder(f)}
            optionalLabel={t("checkout.optional")}
            hint={f.kind === "phone" ? getPhoneFormatHint(country, locale) : null}
            value={f.key === "name" ? name : f.key === "phone" ? phone : f.key === "notes" ? notes : (extra[f.key] ?? "")}
            onChange={(v) => {
              if (f.key === "name") setName(v);
              else if (f.key === "phone") setPhone(v);
              else if (f.key === "notes") setNotes(v);
              else setExtra((prev) => ({ ...prev, [f.key]: v }));
            }}
          />
          {/* G5 (#228, review fix): before the shopper types, right under the
              phone, what may happen to what they enter here. */}
          {f.key === "phone" && (
            <p className="-mt-1 text-xs text-muted-foreground" data-testid="missed-notice">{t("checkout.missedNotice")}</p>
          )}
          </Fragment>
        ))}
        {/* OPTIONAL, and the label says what it is FOR rather than just what it
            is. An address asked for with no stated purpose reads as a mailing
            list, which is both why people decline and why the column it lands
            in carries a purpose-limitation contract (`orders.customerEmail`).
            The only thing sent to it is this order's own tax document.

            Not in the submit-disabled guard below, deliberately: name and phone
            gate the order because the restaurant cannot deliver without them; a
            tax receipt is the seller's obligation to FILE, not the buyer's to
            receive, so a blank here costs the customer their emailed copy and
            nothing else. When the merchant designated the store's own email
            field as the receipt email, that one input serves both (spec §2), so
            this one is not shown twice; a merely relabelled field never does. */}
        {fiscalEnabled && !registryEmail && (
          <div className="grid gap-1.5">
            <Label htmlFor="co-email">{t("checkout.email")}</Label>
            <Input id="co-email" placeholder={t("checkout.emailPlaceholder")} dir="ltr" className="text-start" type="email" inputMode="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
        )}
        {whatsappFollowUp && (
          <label className="flex items-start gap-2 text-sm text-ink">
            <input id="co-wa-consent" type="checkbox" checked={whatsappConsent} onChange={(e) => setWhatsappConsent(e.target.checked)} className="mt-0.5 size-4" />
            {t("checkout.whatsappConsent")}
          </label>
        )}
        {fulfillment === "delivery" && (
          <>
            {areaGroups.structured && (
              <div className="grid gap-1.5">
                <Label htmlFor="co-governorate">{t(country === "SA" ? "checkout.region" : "checkout.governorate")}</Label>
                <select
                  id="co-governorate"
                  value={governorateId}
                  onChange={(e) => {
                    setGovernorateId(e.target.value);
                    // An area belongs to one governorate: a new governorate clears the pick.
                    setAreaId("");
                  }}
                  className="h-9 rounded-md border border-input bg-transparent px-3 text-base outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm"
                >
                  <option value="">{t(country === "SA" ? "checkout.selectRegion" : "checkout.selectGovernorate")}</option>
                  {areaGroups.governorates.map((g) => (
                    <option key={g.id} value={g.id}>{g.id === OTHER_AREAS ? t("checkout.otherAreas") : text(g.nameEn, g.nameAr)}</option>
                  ))}
                </select>
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="co-area">{t("checkout.area")}</Label>
              <select
                id="co-area"
                value={areaId}
                disabled={areaGroups.structured && !governorateId}
                onChange={(e) => setAreaId(e.target.value)}
                className="h-9 rounded-md border border-input bg-transparent px-3 text-base outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 md:text-sm"
              >
                <option value="">{t("checkout.selectArea")}</option>
                {(areaGroups.structured ? areaGroups.areasIn(governorateId) : areas).map((a) => (
                  <option key={a.id} value={a.id}>
                    {t(a.etaMinutes ? "checkout.areaOptionEta" : "checkout.areaOption", {
                      name: text(a.nameEn, a.nameAr),
                      fee: money(Number(a.deliveryFee), currency),
                      duration: tn("time.minutes", a.etaMinutes ?? 0),
                    })}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="co-address">{t("checkout.address")}</Label>
              <Input id="co-address" placeholder={t("checkout.addressPlaceholder")} value={address} onChange={(e) => setAddress(e.target.value)} />
            </div>
          </>
        )}
      </div>

      <div className="card-lift rounded-2xl border border-border bg-card p-4">
        <div className="divide-y divide-border">
          {cart.lines.map((l, i) => (
            <div key={i} className="py-2 text-sm">
              <div className="flex justify-between">
                <span className="text-ink">{l.quantity}× {lineName(l, locale)}</span>
                <span className="font-mono text-ink">{money(l.unitPrice * l.quantity, currency)}</span>
              </div>
              {(promo.lineDiscounts[i] ?? 0) > 0 && (
                <div className="flex justify-between text-xs text-status-ready-fg" data-testid="line-discount">
                  <span>
                    {promo.applied.filter((a) => (a.lineAmounts[i] ?? 0) > 0).map((a) => text(a.nameEn, a.nameAr)).join(" · ")}
                  </span>
                  <span className="font-mono">{t("checkout.lineDiscount", { amount: money(promo.lineDiscounts[i], currency) })}</span>
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="mt-2 space-y-1.5 border-t border-border pt-3 text-sm">
          <Row label={t("checkout.subtotal")} value={money(promo.merchandiseSubtotal, currency)} />
          {promo.applied.map((a) => (
            <Row
              key={a.promotionId}
              label={a.code ? `${text(a.nameEn, a.nameAr)} (${a.code})` : text(a.nameEn, a.nameAr)}
              value={t("checkout.lineDiscount", { amount: money(a.lineDiscount + a.deliveryDiscount, currency) })}
              accent
            />
          ))}
          {totals.serviceChargeAmount > 0 && (
            <Row label={t("checkout.serviceCharge")} value={money(totals.serviceChargeAmount, currency)} />
          )}
          {totals.vatAmount > 0 && (
            <Row
              label={t(totals.vatIncludedInPrices ? "checkout.vatIncluded" : "checkout.vat", { rate: totals.vatRate })}
              value={money(totals.vatAmount, currency)}
            />
          )}
          {fulfillment === "delivery" && <Row label={t("checkout.deliveryFee")} value={money(deliveryFee, currency)} />}
          <Row label={t("checkout.total")} value={money(totals.total, currency)} bold />
        </div>
        <div className="mt-4 border-t border-border pt-3">
          {couponOutcome?.status === "applied" ? (
            <div className="flex items-center justify-between text-sm">
              <span className="font-medium text-status-ready-fg">{t("checkout.couponApplied", { code: couponOutcome.code })}</span>
              <button type="button" className="text-xs text-muted-foreground hover:text-destructive" onClick={removeCoupon}>
                {t("checkout.couponRemove")}
              </button>
            </div>
          ) : (
            <div className="grid gap-1.5">
              <Label htmlFor="co-coupon">{t("checkout.couponLabel")}</Label>
              <div className="flex gap-2">
                <Input
                  id="co-coupon" dir="ltr" className="text-start uppercase" autoComplete="off"
                  placeholder={t("checkout.couponPlaceholder")} value={couponInput}
                  onChange={(e) => setCouponInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void applyCoupon(); } }}
                />
                <Button type="button" variant="outline" disabled={couponBusy || !couponInput.trim()} onClick={() => void applyCoupon()}>
                  {couponBusy ? t("checkout.couponChecking") : t("checkout.couponApply")}
                </Button>
              </div>
            </div>
          )}
          {(couponError ?? couponRejectedMessage) && (
            <p role="alert" className="mt-2 text-sm font-medium text-destructive">{couponError ?? couponRejectedMessage}</p>
          )}
        </div>
        {minShortfall > 0 && (
          <p className="mt-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm font-medium text-destructive">
            {t("checkout.minShortfall", { amount: money(minShortfall, currency) })}
          </p>
        )}
      </div>

      <div className="card-lift space-y-2 rounded-2xl border border-border bg-card p-4">
        <div className="grid gap-1.5">
          <Label htmlFor="co-payment">{t("checkout.payment")}</Label>
          <select
            id="co-payment"
            value={payMethod}
            onChange={(e) => {
              setPayMethod(e.target.value);
              setPayRef("");
              // A receipt belongs to one transfer: changing the method drops it.
              clearProof();
            }}
            className="h-9 rounded-md border border-input bg-transparent px-3 text-base outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm"
          >
            <option value="cash">{t("checkout.cashOnDelivery")}</option>
            {methods.map((m) => (
              <option key={m.type} value={m.type}>{paymentMethodLabel({ t }, m)}</option>
            ))}
          </select>
        </div>
        {selectedMethod && (
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
            {selectedMethod.type === "bank" ? (
              // A bank transfer is three facts, each on its own labelled line so
              // the shopper can copy them one at a time into their banking app.
              <div className="text-ink">
                <p>{t("checkout.bankTransferTo")}</p>
                <dl className="mt-2 space-y-1.5">
                  {[
                    { label: t("checkout.bankName"), value: selectedMethod.bankName },
                    { label: t("checkout.bankAccountHolder"), value: selectedMethod.accountHolder },
                    // Latin letters and digits: always left-to-right, even on an Arabic page.
                    { label: t("checkout.bankAccountNumber"), value: selectedMethod.payToDetail, ltr: true },
                  ].map((row) => row.value && (
                    <div key={row.label} className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <dt className="text-xs text-muted-foreground">{row.label}</dt>
                      <dd dir={row.ltr ? "ltr" : undefined} className="select-all break-all font-semibold">{row.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ) : (
            <p className="text-ink">
              {selectedMethod.payToDetail ? (
                // The sentence comes from the dictionary; the pay-to detail keeps
                // its emphasis by splitting around the placeholder.
                (() => {
                  const [before, after] = t("checkout.sendPaymentTo", { detail: "\u0000" }).split("\u0000");
                  return <>{before}<span dir="ltr" className="font-semibold">{selectedMethod.payToDetail}</span>{after}</>;
                })()
              ) : (
                t("checkout.enterReferenceBelow")
              )}
            </p>
            )}
            <Input
              value={payRef}
              onChange={(e) => setPayRef(e.target.value)}
              placeholder={t("checkout.referencePlaceholder")}
              aria-invalid={missingPaymentRef}
              className="mt-2"
            />

            {/* The receipt, beside the reference. Optional: the reference alone
                still places the order, the screenshot is what lets the merchant
                confirm it without opening their banking app. */}
            <div className="mt-3">
              <Label htmlFor="co-proof" className="text-sm font-medium text-ink">{t("checkout.proofLabel")}</Label>
              <p className="mt-1 text-xs text-muted-foreground">{t("checkout.proofHelp")}</p>
              <input
                id="co-proof"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="sr-only"
                onChange={(e) => {
                  setProofError(null);
                  const f = e.target.files?.[0];
                  e.target.value = ""; // picking the same file again must fire onChange
                  if (!f) return;
                  if (!["image/jpeg", "image/png", "image/webp"].includes(f.type)) {
                    setProofError(t("checkout.proofBadType"));
                    return;
                  }
                  // Always decoded, scaled to fit and re-encoded as JPEG in the
                  // browser: a phone photo is larger than the platform will
                  // accept, and re-encoding drops its EXIF (location) data.
                  setProofPreparing(true);
                  void prepareReceiptImage(f).then((prepared) => {
                    setProofPreparing(false);
                    if (!prepared.ok) {
                      setProofError(t(prepared.reason === "too_large" ? "checkout.proofTooLarge" : "checkout.proofBadType"));
                      return;
                    }
                    clearProof();
                    setProofFile(prepared.file);
                    setProofPreview(URL.createObjectURL(prepared.file));
                  });
                }}
              />
              {proofFile ? (
                <div className="mt-2 flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-2.5">
                  <div className="flex min-w-0 items-center gap-3">
                    {proofPreview && (
                      // eslint-disable-next-line @next/next/no-img-element -- a local object URL
                      <img src={proofPreview} alt={t("checkout.proofPreviewAlt")} className="size-12 flex-none rounded-lg object-cover" />
                    )}
                    <div className="min-w-0">
                      <p dir="ltr" className="truncate text-start text-xs font-medium text-ink">{proofFile.name}</p>
                      <p className="text-[11px] text-muted-foreground">{t("checkout.fileSizeMb", { size: (proofFile.size / 1024 / 1024).toFixed(2) })}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={clearProof}
                    className="flex-none text-xs font-medium text-destructive hover:underline"
                  >
                    {t("common.remove")}
                  </button>
                </div>
              ) : (
                <label
                  htmlFor="co-proof"
                  className="mt-2 flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-card px-3 py-2.5 text-xs font-semibold text-ink transition-colors hover:border-primary-ink/50"
                >
                  <span aria-hidden>📎</span>
                  {proofPreparing ? t("checkout.proofPreparing") : t("checkout.proofChoose")}
                </label>
              )}
              {proofError && <p role="alert" className="mt-1.5 text-xs text-destructive">{proofError}</p>}
            </div>
          </div>
        )}
      </div>

      {/* The bot check's hidden field (review fix): a meaningless name that no
          autofill or password manager recognises, autocomplete off, out of
          the tab order and hidden from assistive technology. */}
      <div aria-hidden="true" className="absolute -start-[9999px] h-px w-px overflow-hidden opacity-0">
        <input
          ref={honeypotRef} name="sv_hp_ref" id="sv_hp_ref" type="text" tabIndex={-1} autoComplete="off"
          aria-hidden="true" data-1p-ignore="true" data-lpignore="true" data-form-type="other" defaultValue=""
        />
      </div>

      {codeSentTo !== null && (
        <div className="grid gap-2 rounded-lg border border-border p-3" data-testid="phone-code">
          <p className="text-sm font-semibold text-ink">{t("checkout.phoneCodeTitle")}</p>
          <p className="text-xs text-muted-foreground">{t("checkout.phoneCodeBody", { phone: codeSentTo })}</p>
          <label className="grid gap-1 text-sm">
            <span>{t("checkout.phoneCodeLabel")}</span>
            <input
              value={phoneCode} onChange={(e) => setPhoneCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              inputMode="numeric" autoComplete="one-time-code" dir="ltr"
              className="rounded-lg border border-border bg-background px-3 py-2 font-mono tracking-widest"
            />
          </label>
          <button type="button" className="justify-self-start text-xs underline" disabled={submitting} onClick={() => submit({ resendCode: true })}>
            {t("checkout.phoneCodeResend")}
          </button>
        </div>
      )}

      {error && <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm font-medium text-destructive">{error}</p>}

      <Button
        onClick={() => submit()}
        disabled={submitting || proofPreparing || !name || !phone || minShortfall > 0 || missingPaymentRef}
        className="card-lift w-full rounded-full py-6 text-base transition-all active:scale-[0.98]"
      >
        {submitting
          ? t("checkout.placing")
          : codeSentTo !== null ? t("checkout.phoneCodeConfirm")
          : t("checkout.placeOrder", { method: selectedMethod ? paymentMethodLabel({ t }, selectedMethod) : t("checkout.cash"), total: money(totals.total, currency) })}
      </Button>
      <p className="text-xs text-muted-foreground">{t("checkout.finalPrice")}</p>
    </div>
  );
}

function referrerHost(): string | null {
  try {
    return document.referrer ? new URL(document.referrer).host : null;
  } catch {
    return null;
  }
}

/** One registry field's input. Ids: `co-name`, `co-phone`, `co-notes` as before; `co-field-<key>` for the rest. */
function FieldInput({ field, label, placeholder, optionalLabel, hint, value, onChange }: {
  field: ResolvedCheckoutField; label: string; placeholder: string; optionalLabel: string;
  hint: string | null; value: string; onChange: (v: string) => void;
}) {
  const id = COLUMN_FIELDS.has(field.key) ? `co-${field.key}` : `co-field-${field.key}`;
  const latin = field.kind === "email" || field.kind === "national_address";
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id}>
          {label}
          {!field.required && <span className="ms-1 text-xs font-normal text-muted-foreground">({optionalLabel})</span>}
        </Label>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
      <Input
        id={id}
        name={field.key}
        placeholder={placeholder}
        value={value}
        required={field.required}
        dir={latin ? "ltr" : undefined}
        className={latin ? "text-start" : undefined}
        type={field.kind === "email" ? "email" : "text"}
        inputMode={field.kind === "phone" ? "tel" : field.kind === "email" ? "email" : undefined}
        autoComplete={field.key === "name" ? "name" : field.key === "phone" ? "tel" : field.kind === "email" ? "email" : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function Row({ label, value, bold, accent }: { label: string; value: string; bold?: boolean; accent?: boolean }) {
  return (
    <div className={`flex justify-between ${bold ? "font-display font-bold text-ink" : accent ? "text-status-ready-fg" : "text-muted-foreground"}`}>
      <span>{label}</span>
      <span className="font-mono">{value}</span>
    </div>
  );
}
