import { loadPrintModel } from "../load";
import { PrintFrame } from "../PrintFrame";
import { InvoiceDocument } from "../PrintDocuments";

export default async function InvoicePrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const model = await loadPrintModel(id);
  return (
    <PrintFrame orderId={id} model={model} other={{ href: `/dashboard/orders/${id}/print/packing-slip`, label: model.copy.packingSlip }}>
      <InvoiceDocument model={model} />
    </PrintFrame>
  );
}
