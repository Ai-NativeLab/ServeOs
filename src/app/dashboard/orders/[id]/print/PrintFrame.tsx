import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { PrintModel } from "./print-model";
import { PrintButton } from "./PrintButton";

/**
 * On screen: the document inside the dashboard, with a toolbar. On paper: the
 * document and nothing else.
 *
 * The print rule hides EVERYTHING and then un-hides `#print-area`, rather than
 * naming the sidebar and top bar to hide. Naming them would break silently the
 * day the dashboard shell gains a new element; this cannot.
 */
const PRINT_CSS = `
@media print {
  body * { visibility: hidden !important; }
  #print-area, #print-area * { visibility: visible !important; }
  #print-area { position: absolute; inset-block-start: 0; inset-inline-start: 0; width: 100%; max-width: none; margin: 0; padding: 0; }
  html, body { background: #fff !important; }
  @page { margin: 14mm; }
}
`;

export function PrintFrame({ orderId, model, other, children }: {
  orderId: string;
  model: PrintModel;
  /** The sibling document, offered as a link from this one. */
  other: { href: string; label: string };
  children: React.ReactNode;
}) {
  return (
    <>
      <style>{PRINT_CSS}</style>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href={`/dashboard/orders/${orderId}`} className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" strokeWidth={1.5} /> {model.copy.back}
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <Link href={other.href} className="rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-muted">{other.label}</Link>
          <PrintButton label={model.copy.print} />
        </div>
      </div>
      <div className="rounded-xl border bg-white shadow-sm overflow-x-auto">{children}</div>
    </>
  );
}
