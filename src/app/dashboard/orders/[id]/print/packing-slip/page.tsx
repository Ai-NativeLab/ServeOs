import { loadPrintModel } from "../load";
import { PrintFrame } from "../PrintFrame";
import { PackingSlipDocument } from "../PrintDocuments";

export default async function PackingSlipPrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const model = await loadPrintModel(id);
  return (
    <PrintFrame orderId={id} model={model} other={{ href: `/dashboard/orders/${id}/print/invoice`, label: model.copy.invoice }}>
      <PackingSlipDocument model={model} />
    </PrintFrame>
  );
}
