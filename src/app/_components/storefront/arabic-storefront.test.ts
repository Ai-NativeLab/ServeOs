import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "@/lib/i18n/client";
import type { Locale } from "@/lib/i18n";
import type { PublishedMenu } from "@/server/catalog/schema";
import type { Branch } from "@/server/branches/schema";
import { RestaurantStorefront } from "./templates/RestaurantStorefront";
import { RetailStorefront } from "./templates/RetailStorefront";
import { PharmacyStorefront } from "./templates/PharmacyStorefront";
import { TimberStorefront } from "./templates/TimberStorefront";
import { OnlineStoreStorefront } from "./templates/OnlineStoreStorefront";
import { en as EN } from "@/lib/i18n/en";
import { CartBar } from "./CartBar";
import { CheckoutForm } from "@/app/checkout/CheckoutForm";
import { AccountForms } from "@/app/account/AccountForms";
import { StatusPoller } from "@/app/order/[token]/StatusPoller";
import type { Cart } from "../cart";

// The branch picker reads the App Router; there is none in a static render.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

/**
 * R1's done-when, as far as a render can check it: an Arabic page carries no
 * English interface text. Everything a shopper reads or a screen reader says —
 * text nodes plus aria-label / placeholder / alt / title — is collected and
 * must contain no Latin letters, apart from a short, explicit allowlist.
 */
function readable(html: string): string {
  const attrs = [...html.matchAll(/\s(?:aria-label|placeholder|alt|title)="([^"]*)"/g)].map((m) => m[1]);
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ");
  return [text, ...attrs].join(" ").replace(/&[a-z#0-9]+;/gi, " ");
}

const ALLOWED = [
  "English", "View this site in English", // the switch names the OTHER language
  "01XXXXXXXXX", "05XXXXXXXX",             // phone format hints are digit patterns
  "you@example.com",
  "JPG", "PNG", "WebP", "PDF",             // file-format names
];

function latinLeftovers(html: string): string[] {
  let text = readable(html);
  for (const ok of [...ALLOWED].sort((a, b) => b.length - a.length)) text = text.split(ok).join(" ");
  return [...new Set(text.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [])];
}

function render(locale: Locale, el: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(LocaleProvider, { locale }, el));
}

const product = (over: Partial<PublishedMenu["categories"][number]["products"][number]> = {}) => ({
  id: "p-1", nameEn: "Margherita", nameAr: "مارجريتا", descriptionEn: "Tomato and basil.", descriptionAr: "طماطم وريحان.",
  effectivePrice: 145, unitOfMeasure: null, requiresPrescription: false, imageUrl: null, brand: null, inStock: true,
  variants: [], isFeatured: false, createdAt: new Date("2020-01-01").toISOString(), modifierGroups: [], ...over,
});

const menu: PublishedMenu = {
  categories: [{
    id: "c-1", nameEn: "Pizza", nameAr: "بيتزا", imageUrl: null,
    products: [
      product({ id: "p-1", isFeatured: true }),
      product({ id: "p-2", nameEn: "Diavola", nameAr: "ديافولا", descriptionEn: "Spicy.", descriptionAr: "حارة." }),
      product({ id: "p-3", nameEn: "Marinara", nameAr: "مارينارا", inStock: false, descriptionEn: null, descriptionAr: null }),
    ],
  }],
};

const branch = {
  id: "b-1", name: "الفرع الرئيسي", address: "المعادي", phone: "01000000000", isActive: true, acceptingOrders: true,
  openingHours: [{ day: 0, open: "10:00", close: "23:00", closed: false }, { day: 5, open: "10:00", close: "23:00", closed: true }],
} as unknown as Branch;

const shellProps = (locale: Locale) => ({
  tenant: { name: "بيتزا روما", logoUrl: null, coverImageUrl: null, tagline: "على الحطب", cuisine: "إيطالي", currency: "EGP", primaryColor: "#0F172A" },
  banners: [], menu, branches: [branch], branchSummaries: [{ id: "b-1", name: "الفرع الرئيسي", open: true }],
  activeBranch: branch, openState: { open: true, closesAt: "23:00" } as never, paused: false, orderingEnabled: true,
  slug: "roma", popularIds: ["p-2"], whatsappNumber: "201000000000", locale,
});

describe("Arabic storefront renders no English interface text", () => {
  it.each([
    ["restaurant", RestaurantStorefront],
    ["retail", RetailStorefront],
    ["pharmacy", PharmacyStorefront],
    ["timber", TimberStorefront],
  ] as const)("%s template", (_name, Template) => {
    const html = render("ar", React.createElement(Template, shellProps("ar")));
    expect(latinLeftovers(html)).toEqual([]);
    expect(html).toContain("مارجريتا");
  });

  it("the same template in English still reads in English", () => {
    const html = render("en", React.createElement(RestaurantStorefront, shellProps("en")));
    expect(html).toContain("Margherita");
    expect(html).toContain('aria-label="Add Diavola to cart"');
    expect(html).toContain("Find us");
  });

  it("a paused, closed store", () => {
    const closed = { ...shellProps("ar"), openState: { open: false, opensAt: "10:00" } as never };
    expect(latinLeftovers(render("ar", React.createElement(RestaurantStorefront, closed)))).toEqual([]);
    expect(latinLeftovers(render("ar", React.createElement(RestaurantStorefront, { ...closed, paused: true })))).toEqual([]);
  });

  it("falls back to the English name only where the Arabic one is empty", () => {
    const partial: PublishedMenu = { categories: [{ ...menu.categories[0], products: [product({ nameAr: "" })] }] };
    const html = render("ar", React.createElement(RestaurantStorefront, { ...shellProps("ar"), menu: partial }));
    expect(latinLeftovers(html)).toEqual(["Margherita"]);
  });

  it("the cart bar", () => {
    const html = render("ar", React.createElement(CartBar, { count: 2, subtotal: 290, onOpen: () => {}, currency: "EGP" }));
    expect(latinLeftovers(html)).toEqual([]);
    expect(html).toContain("عرض السلة");
  });
});

const cart: Cart = {
  branchId: "b-1",
  lines: [{
    productId: "p-2", nameEn: "Diavola", nameAr: "ديافولا", quantity: 2, unitPrice: 175,
    selectedOptionIds: [], modifierSummaryEn: "Large", modifierSummaryAr: "كبير",
  }],
};

const checkoutProps = {
  slug: "roma", branchId: "b-1", branchName: "الفرع الرئيسي", currency: "EGP", openNow: true,
  pricing: { vatEnabled: true, vatRate: 14, pricesIncludeVat: true, serviceChargeRate: 12 },
  slots: [{ iso: "2030-01-01T18:00:00.000Z", label: "Tue 18:00", day: "Today" as const }],
  methods: [{ type: "vodafone_cash", label: "فودافون كاش", payToDetail: "01000000000" }],
  initialName: "أحمد", initialPhone: "01012345678", initialAddress: "شارع 9", initialCart: cart, fiscalEnabled: true,
};

describe("Arabic checkout, account and order status render no English interface text", () => {
  it("the checkout form", () => {
    const html = render("ar", React.createElement(CheckoutForm, checkoutProps));
    expect(latinLeftovers(html)).toEqual([]);
    expect(html).toContain("ديافولا");
    expect(html).not.toContain("Diavola");
    expect(html).toContain("تأكيد الطلب");
  });

  it("a payment method left at its default name is translated; one the merchant named is not", () => {
    const methods = [
      { type: "vodafone_cash", label: "Vodafone Cash", payToDetail: "01000000000" },
      { type: "instapay", label: "حساب المحل", payToDetail: "shop@instapay" },
    ];
    const html = render("ar", React.createElement(CheckoutForm, { ...checkoutProps, methods }));
    expect(html).toMatch(/<option[^>]*value="vodafone_cash"[^>]*>فودافون كاش<\/option>/);
    expect(html).toMatch(/<option[^>]*value="instapay"[^>]*>حساب المحل<\/option>/);
    expect(latinLeftovers(html)).toEqual([]);
  });

  it("the checkout form in English is unchanged for an English shopper", () => {
    const html = render("en", React.createElement(CheckoutForm, checkoutProps));
    expect(html).toContain("Diavola");
    expect(html).toContain("Cash on delivery");
    expect(html).toMatch(/Place order \(Cash\)/);
  });

  it("the receipt upload beside the payment reference", () => {
    const paying = { ...checkoutProps, initialPayMethod: "vodafone_cash" };
    const ar = render("ar", React.createElement(CheckoutForm, paying));
    expect(latinLeftovers(ar)).toEqual([]);
    expect(ar).toContain("رقم العملية");
    expect(ar).toMatch(/<input[^>]*type="file"[^>]*accept="image\/jpeg,image\/png,image\/webp"/);
    const en = render("en", React.createElement(CheckoutForm, paying));
    expect(en).toContain("Payment screenshot");
    // Cash on delivery has nothing to prove.
    expect(render("en", React.createElement(CheckoutForm, checkoutProps))).not.toContain("Payment screenshot");
  });

  it("a bank transfer shows the bank, the account holder and the account number on separate lines", () => {
    const bank = { type: "bank", label: "Bank transfer", payToDetail: "EG380019000500000000263180002", bankName: "البنك الأهلي المصري", accountHolder: "مطعم النيل" };
    const paying = { ...checkoutProps, methods: [bank], initialPayMethod: "bank" };
    const ar = render("ar", React.createElement(CheckoutForm, paying));
    expect(ar).toContain("البنك الأهلي المصري");
    expect(ar).toContain("مطعم النيل");
    expect(ar).toContain("EG380019000500000000263180002");
    expect(ar).toContain("اسم صاحب الحساب");
    expect(ar).toMatch(/<option[^>]*value="bank"[^>]*>تحويل بنكي<\/option>/);
    expect(latinLeftovers(ar.replace("EG380019000500000000263180002", ""))).toEqual([]);
    const en = render("en", React.createElement(CheckoutForm, paying));
    expect(en).toContain("Account holder");
    expect(en).toContain("Account number / IBAN");
  });

  it("the empty-cart and wrong-branch states", () => {
    expect(latinLeftovers(render("ar", React.createElement(CheckoutForm, { ...checkoutProps, initialCart: { branchId: null, lines: [] } })))).toEqual([]);
    expect(latinLeftovers(render("ar", React.createElement(CheckoutForm, { ...checkoutProps, initialCart: { ...cart, branchId: "b-other" } })))).toEqual([]);
  });

  it("the account sign-in and register forms", () => {
    expect(latinLeftovers(render("ar", React.createElement(AccountForms)))).toEqual([]);
  });

  it("the order status tracker", () => {
    const steps = ["pending", "confirmed", "preparing", "ready", "completed"];
    const labels = { pending: "قيد الانتظار", confirmed: "تم التأكيد", preparing: "قيد التحضير", ready: "جاهز", completed: "مكتمل", cancelled: "ملغي", rejected: "مرفوض" };
    for (const status of ["pending", "cancelled"]) {
      const html = render("ar", React.createElement(StatusPoller, {
        token: "tok", slug: "roma", initialStatus: status, steps, terminal: ["completed", "rejected", "cancelled"],
        cancellable: true, statusLabels: labels, realtime: null,
      }));
      expect(latinLeftovers(html), status).toEqual([]);
    }
  });
});

describe("online store (S1): the store template and the shipping checkout", () => {
  const implicit = { ...branch, name: "نايل ثريدز", address: null, openingHours: [] } as unknown as Branch;
  const storeProps = (locale: Locale) => ({
    ...shellProps(locale), branches: [implicit], activeBranch: implicit,
    branchSummaries: [{ id: "b-1", name: "نايل ثريدز", open: true }],
    openState: { open: true, closesAt: null } as never, openLabel: "Open", etaLabel: locale === "ar" ? "التوصيل خلال 2–4 أيام" : "Delivery in 2–4 days",
  });

  it("renders the store in Arabic with no English interface text", () => {
    const html = render("ar", React.createElement(OnlineStoreStorefront, storeProps("ar")));
    expect(latinLeftovers(html)).toEqual([]);
    expect(html).toContain("المنتجات");
    expect(html).toContain("التوصيل خلال 2–4 أيام");
  });

  it("says nothing about opening hours or branches", () => {
    const html = render("en", React.createElement(OnlineStoreStorefront, storeProps("en")));
    expect(html).toContain("Products");
    expect(html).toContain("Delivery in 2–4 days");
    // The shell would print the open label beside the hero; the store template drops it.
    expect(html).not.toMatch(new RegExp(`>${EN["store.open"]}<`));
    expect(html).not.toContain(EN["store.closedPreorder"]);
  });

  it("still tells shoppers when the store is paused", () => {
    const html = render("ar", React.createElement(OnlineStoreStorefront, { ...storeProps("ar"), paused: true }));
    expect(latinLeftovers(html)).toEqual([]);
    expect(html).toContain("لا نستقبل طلبات حالياً.");
  });

  const zones = [{
    id: "z-1", nameEn: "Cairo & Giza", nameAr: "القاهرة والجيزة", areas: ["القاهرة", "الجيزة"],
    fee: 50, freeShippingThreshold: 1000, etaMinDays: 2, etaMaxDays: 4,
  }];
  const shippingCheckout = { ...checkoutProps, fulfilmentOptions: ["shipping" as const], shippingZones: zones };

  it("the shipping checkout in Arabic: a full address, no slot picker, no pickup", () => {
    const html = render("ar", React.createElement(CheckoutForm, shippingCheckout));
    expect(latinLeftovers(html)).toEqual([]);
    for (const label of ["عنوان الشحن", "المحافظة", "اختر المحافظة", "المدينة / الحي", "الشارع ورقم العقار", "علامة مميزة (اختياري)"]) {
      expect(html, label).toContain(label);
    }
    expect(html).toMatch(/<optgroup label="القاهرة والجيزة">/);
    expect(html).toContain('value="z-1|الجيزة"');
    expect(html).not.toContain(">استلام<");   // no pickup segment (cash "عند الاستلام" is fine)
    expect(html).not.toContain('data-testid="slot"');
  });

  it("the shipping checkout in English", () => {
    const html = render("en", React.createElement(CheckoutForm, { ...shippingCheckout, shippingZones: [{ ...zones[0], areas: ["Cairo", "Giza"] }] }));
    expect(html).toContain("Shipping address");
    expect(html).toContain("Governorate");
    expect(html).toMatch(/<optgroup label="Cairo &amp; Giza">/);
    expect(html).not.toMatch(/>pickup</i);
    expect(html).not.toContain("Schedule");
  });

  it("a retailer with a zone gets shipping as a third choice, delivery still first", () => {
    const html = render("en", React.createElement(CheckoutForm, { ...checkoutProps, fulfilmentOptions: ["delivery", "pickup", "shipping"] as const, shippingZones: zones }));
    const segments = [...html.matchAll(/<button type="button" class="[^"]*capitalize[^"]*">([^<]+)<\/button>/g)].map((m) => m[1]);
    expect(segments).toEqual(["delivery", "pickup", "shipping"]);
  });
});
