import { CalendarClock, ShieldCheck, Pill, Monitor, Package, ChartColumn } from "lucide-react";
import type { Localized } from "../types";
import type { TradeContent } from "./index";

export const pharmacy: Localized<TradeContent> = {
  ar: {
    label: "صيدليات",
    badge: "تشغيلات · صلاحية · وصفات",
    headlineLead: "ألا تملك موقعًا لصيدليتك؟",
    subhead:
      "رفوفك على الإنترنت، ومنضدتك ملتزمة — بِع الأدوية التي لا تحتاج وصفة من متجرك، ويراجع الصيدلي كل وصفة قبل تجهيز الطلب، وتبقى التشغيلات المنتهية خارج البيع. لوحة واحدة للمخزون والتشغيلات والمبيعات.",
    photoCaption: "صيدلية تعمل، لا برنامج آخر.",
    features: [
      { icon: CalendarClock, title: "التشغيلة والصلاحية", description: "لكل عبوة رقم تشغيلة وتاريخ صلاحية — والنظام لا يبيع من تشغيلة منتهية الصلاحية." },
      { icon: ShieldCheck, title: "صرف الوصفات", description: "ميّز الأدوية التي تحتاج وصفة — يرفع العميل وصفته، وينتظر الطلب موافقة الصيدلي." },
      { icon: Pill, title: "البدائل الجنيسة", description: "اعرض البديل المكافئ عند نفاد الصنف التجاري.", roadmap: true },
      { icon: Monitor, title: "نقطة البيع", description: "نظام واحد للمنضدة والويب — دون تسوية يدوية." },
      { icon: Package, title: "إدارة المخزون", description: "تُحرّك كل عملية بيع المخزون، فيبقى الرف والشاشة متطابقين." },
      { icon: ChartColumn, title: "تقارير لحظية", description: "اعرف ما يتحرك، وما أوشك على النفاد، وفي أي فرع." },
    ],
    steps: [
      { title: "جهّز رفوفك", description: "المنتجات والتشغيلات وتواريخ الصلاحية — بالعربية والإنجليزية." },
      { title: "اخدم عملاءك", description: "بيع دون وصفة، ووصفات يراجعها الصيدلي." },
      { title: "كل شيء في لوحة واحدة", description: "تتحدّث المبيعات والمخزون والتشغيلات معًا." },
    ],
    ticket: {
      ref: "طلب #٧٧٦",
      channel: "أونلاين · وصفة",
      lines: [
        { qty: "٢×", name: "باراسيتامول ٥٠٠ ملغ", meta: "تشغيلة B-2291 · تنتهي ٠٤/٢٧", amount: "٢٤٫٠٠" },
        { qty: "١×", name: "أموكسيسيلين ٢٥٠ ملغ", meta: "يحتاج وصفة · تم رفعها", amount: "٦٠٫٠٠" },
      ],
      status: "ما زال لدى الصيدلي",
      total: "٨٤٫٠٠",
    },
  },
  en: {
    label: "Pharmacy",
    badge: "Batches · Expiry · Prescriptions",
    headlineLead: "No pharmacy website?",
    subhead:
      "Your shelf online, your counter compliant — sell over-the-counter lines from a storefront, have a pharmacist review every prescription before the order is released, and keep expired batches out of your sales. One dashboard for stock, batches, and sales.",
    photoCaption: "A working pharmacy, not another program.",
    features: [
      { icon: CalendarClock, title: "Batch & Expiry", description: "Every box carries its batch and expiry date — a sale is never drawn from an expired batch." },
      { icon: ShieldCheck, title: "Prescription Handling", description: "Flag prescription-only lines — the customer uploads the prescription and the order waits for a pharmacist's approval." },
      { icon: Pill, title: "Generic Substitutes", description: "Offer the equivalent when the brand is out of stock.", roadmap: true },
      { icon: Monitor, title: "Point of Sale", description: "One system for the counter and the web — nothing to reconcile by hand." },
      { icon: Package, title: "Stock Control", description: "Every sale moves stock, so the shelf and the screen agree." },
      { icon: ChartColumn, title: "Live Analytics", description: "See what's moving, what's running low, and in which branch." },
    ],
    steps: [
      { title: "Load your shelf", description: "Products, batches, and expiry dates — in English and Arabic." },
      { title: "Serve your customers", description: "Over-the-counter sales and pharmacist-reviewed prescriptions." },
      { title: "It all lands in your dashboard", description: "Sales, stock, and batches update together." },
    ],
    ticket: {
      ref: "Order #776",
      channel: "Online · Rx",
      lines: [
        { qty: "2×", name: "Paracetamol 500mg", meta: "batch B-2291 · exp 04/27", amount: "24.00" },
        { qty: "1×", name: "Amoxicillin 250mg", meta: "Rx required · uploaded", amount: "60.00" },
      ],
      status: "Awaiting pharmacist",
      total: "84.00",
    },
  },
};
