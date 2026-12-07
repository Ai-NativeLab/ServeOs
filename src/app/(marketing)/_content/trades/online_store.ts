import { Globe, Truck, Banknote, Layers, Package, ReceiptText } from "lucide-react";
import type { Localized } from "../types";
import type { TradeContent } from "./index";

/**
 * S1. Claims only what exists once the online-store vertical ships: the
 * storefront, shipping zones (fee, free-shipping threshold, delivery estimate),
 * cash on delivery and the offline transfer methods, variants and stock, and the
 * orders dashboard. Couriers, landing pages, themes, pixels and order protection
 * are separate packages and are NOT mentioned — not even as "Soon" — until they
 * are in production.
 */
export const online_store: Localized<TradeContent> = {
  ar: {
    label: "متجر إلكتروني",
    badge: "متجر إلكتروني · شحن · الدفع عند الاستلام",
    headlineLead: "تبيع أونلاين بلا محل؟",
    subhead:
      "متجرك على رابطك الخاص بالعربية والإنجليزية، والطلبات تصل بعنوان الشحن كاملاً. حدّد مناطق الشحن ورسومها، وتابع الطلبات والمخزون من لوحة تحكم واحدة — دون فروع أو مواعيد عمل.",
    photoCaption: "من رابط متجرك إلى باب العميل.",
    features: [
      { icon: Globe, title: "متجر إلكتروني", description: "منتجاتك على رابطك الخاص، بالعربية والإنجليزية، ومصمم للموبايل أولاً." },
      { icon: Truck, title: "مناطق الشحن", description: "رسوم لكل مجموعة محافظات، وشحن مجاني فوق مبلغ تحدده، ومدة توصيل بالأيام." },
      { icon: Banknote, title: "الدفع عند الاستلام", description: "يطلب العميل دون بطاقة، أو يحوّل عبر إنستاباي أو المحفظة ويرفق صورة الإيصال." },
      { icon: Layers, title: "الأنواع والمقاسات", description: "المقاس واللون — لكلٍّ سعره ومخزونه المستقل." },
      { icon: Package, title: "إدارة المخزون", description: "كل طلب يخصم من المخزون، فلا تبيع ما نفد." },
      { icon: ReceiptText, title: "لوحة الطلبات", description: "كل طلب بعنوانه وحالته في مكان واحد، من التأكيد حتى الشحن." },
    ],
    steps: [
      { title: "سجّل كمتجر إلكتروني", description: "بلا فروع ولا مواعيد عمل — متجرك مفتوح دائماً." },
      { title: "أضف منتجاتك ومناطق الشحن", description: "الأسعار والمقاسات، ورسوم الشحن لكل منطقة." },
      { title: "شارك رابطك", description: "تصلك الطلبات بعنوان الشحن كاملاً ورسومه محسوبة." },
    ],
    ticket: {
      ref: "طلب #٢٠٤١",
      channel: "متجر إلكتروني · شحن",
      lines: [
        { qty: "١×", name: "قميص كتان", meta: "L · رملي", amount: "٤٥٠٫٠٠" },
        { qty: "١×", name: "حقيبة قماش", meta: "أسود", amount: "١٨٠٫٠٠" },
        { qty: "", name: "الشحن", meta: "الجيزة · ٢–٤ أيام", amount: "٥٠٫٠٠" },
      ],
      status: "جاهز للشحن",
      total: "٦٨٠٫٠٠",
    },
  },
  en: {
    label: "Online store",
    badge: "Online store · Shipping · Cash on delivery",
    headlineLead: "Selling online, no shop?",
    subhead:
      "Your store on your own link, in Arabic and English, with every order arriving with a full shipping address. Set your shipping zones and fees, and run orders and stock from one dashboard — no branches, no opening hours.",
    photoCaption: "From your link to the customer's door.",
    features: [
      { icon: Globe, title: "Online Storefront", description: "Your products on your own link, in Arabic and English, built for phones first." },
      { icon: Truck, title: "Shipping Zones", description: "A fee per group of governorates, free shipping above an amount you set, and delivery estimates in days." },
      { icon: Banknote, title: "Cash on Delivery", description: "Customers order without a card, or pay by InstaPay or wallet transfer and attach the receipt." },
      { icon: Layers, title: "Variants", description: "Size and colour — priced and counted separately." },
      { icon: Package, title: "Stock Control", description: "Every order takes from stock, so you don't sell what you've run out of." },
      { icon: ReceiptText, title: "Orders Dashboard", description: "Every order with its address and status in one place, from confirmed to shipped." },
    ],
    steps: [
      { title: "Register as an online store", description: "No branches, no opening hours — your store is always open." },
      { title: "Add products and shipping zones", description: "Prices and sizes, and a shipping fee for each zone." },
      { title: "Share your link", description: "Orders arrive with the full shipping address and the fee worked out." },
    ],
    ticket: {
      ref: "Order #2041",
      channel: "Online store · Shipping",
      lines: [
        { qty: "1×", name: "Linen shirt", meta: "L · Sand", amount: "450.00" },
        { qty: "1×", name: "Canvas tote", meta: "Black", amount: "180.00" },
        { qty: "", name: "Shipping", meta: "Giza · 2–4 days", amount: "50.00" },
      ],
      status: "Ready to ship",
      total: "680.00",
    },
  },
};
