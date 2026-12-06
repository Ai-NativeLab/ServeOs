"use client";
import { useI18n } from "@/lib/i18n/client";

const LABELS = { popular: "badge.popular", new: "badge.new", featured: "badge.featured" } as const;

export function Badge({ kind }: { kind: keyof typeof LABELS }) {
  const { t } = useI18n();
  return <span className={kind === "featured" ? "sf-badge-soft" : "sf-badge"}>{t(LABELS[kind])}</span>;
}
