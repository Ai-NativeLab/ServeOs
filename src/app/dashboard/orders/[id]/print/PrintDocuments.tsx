import type { PrintModel } from "./print-model";

/**
 * The two printable documents. Pure markup from a `PrintModel` — no data
 * access, no hooks — so they render identically on the server and in a test.
 * Plain black-on-white with explicit borders rather than theme tokens: a
 * printer has no dark mode and most have no colour.
 */

function Header({ model, title }: { model: PrintModel; title: string }) {
  const { seller, copy } = model;
  return (
    <header className="flex items-start justify-between gap-6 border-b border-black pb-3">
      <div>
        <div className="text-xl font-bold">{seller.name}</div>
        <div className="text-sm">{seller.branchName}</div>
        {seller.branchAddress && <div className="text-sm">{seller.branchAddress}</div>}
        {seller.branchPhone && <div className="text-sm" dir="ltr">{seller.branchPhone}</div>}
      </div>
      <div className="text-end">
        <h1 className="text-2xl font-bold">{title}</h1>
        <div className="text-sm">{copy.order} <span dir="ltr" className="font-mono font-semibold">{`#${model.orderNumber}`}</span></div>
        <div className="text-sm">{copy.date}: {model.placedAt}</div>
      </div>
    </header>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2 text-sm">
      <span className="min-w-28 shrink-0 font-semibold">{label}</span>
      <span>{children}</span>
    </div>
  );
}

function Parties({ model }: { model: PrintModel }) {
  const { copy } = model;
  return (
    <section className="grid gap-1 py-3">
      <Row label={copy.customer}>{model.customerName}</Row>
      <Row label={copy.phone}><span dir="ltr">{model.customerPhone}</span></Row>
      <Row label={copy.fulfilment}>{model.fulfilment}</Row>
      {model.deliveryArea && <Row label={copy.deliveryArea}>{model.deliveryArea}</Row>}
      {model.deliveryAddress && <Row label={copy.address}>{model.deliveryAddress}</Row>}
      {model.scheduledFor && <Row label={copy.scheduledFor}>{model.scheduledFor}</Row>}
    </section>
  );
}

const cell = "border-b border-black/30 px-2 py-1.5 align-top";

function Shell({ model, children }: { model: PrintModel; children: React.ReactNode }) {
  return (
    <article
      id="print-area" dir={model.dir} lang={model.locale}
      className="mx-auto w-full max-w-3xl bg-white p-6 text-black"
    >
      {children}
    </article>
  );
}

export function InvoiceDocument({ model }: { model: PrintModel }) {
  const { copy, money, fiscal } = model;
  const amount = (v: string) => <span dir="ltr" className="font-mono">{v}</span>;
  return (
    <Shell model={model}>
      <Header model={model} title={copy.invoice} />
      <Parties model={model} />
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-y border-black text-start">
            <th className="px-2 py-1.5 text-start">{copy.item}</th>
            <th className="px-2 py-1.5 text-end">{copy.quantity}</th>
            <th className="px-2 py-1.5 text-end">{copy.unitPrice}</th>
            <th className="px-2 py-1.5 text-end">{copy.amount}</th>
          </tr>
        </thead>
        <tbody>
          {model.lines.map((l) => (
            <tr key={l.id}>
              <td className={cell}>
                <div>{l.name}</div>
                {l.detail && <div className="text-xs">{l.detail}</div>}
              </td>
              <td className={`${cell} text-end font-mono`}>{l.quantity}</td>
              <td className={`${cell} text-end`}>{amount(l.unitPrice)}</td>
              <td className={`${cell} text-end`}>{amount(l.lineTotal)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <section className="ms-auto mt-3 w-full max-w-xs text-sm">
        <div className="flex justify-between py-0.5"><span>{copy.subtotal}</span>{amount(money.subtotal)}</div>
        {money.discount && <div className="flex justify-between py-0.5"><span>{copy.discount}</span>{amount(`-${money.discount}`)}</div>}
        {money.serviceCharge && <div className="flex justify-between py-0.5"><span>{copy.serviceCharge}</span>{amount(money.serviceCharge)}</div>}
        {money.vat && <div className="flex justify-between gap-4 py-0.5"><span>{money.vatLabel}</span>{amount(money.vat)}</div>}
        {money.deliveryFee && <div className="flex justify-between py-0.5"><span>{copy.deliveryFee}</span>{amount(money.deliveryFee)}</div>}
        <div className="mt-1 flex justify-between border-t border-black pt-1 text-base font-bold">
          <span>{copy.total}</span>
          <span><span dir="ltr" className="font-mono">{money.total}</span> {money.currency}</span>
        </div>
        <div className="mt-2 flex justify-between gap-4 py-0.5"><span>{copy.payment}</span><span>{model.payment}</span></div>
      </section>

      {fiscal && (
        <section className="mt-6 flex items-start gap-4 border-t border-black pt-3 text-sm break-inside-avoid">
          {fiscal.qrImageDataUrl && (
            // A data: URL from the fiscal read model — nothing for next/image to optimise.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={fiscal.qrImageDataUrl} alt={copy.scanToVerify} width={128} height={128} className="size-32 shrink-0" />
          )}
          <div className="min-w-0 space-y-1">
            <div className="font-semibold">{copy.taxDocument}</div>
            <Row label={copy.documentType}>{fiscal.docTypeLabel}</Row>
            <Row label={copy.documentStatus}>{fiscal.statusLabel}</Row>
            {fiscal.etaUuid && <Row label={copy.uuid}><span dir="ltr" className="break-all font-mono text-xs">{fiscal.etaUuid}</span></Row>}
            {fiscal.etaLongId && <Row label={copy.longId}><span dir="ltr" className="break-all font-mono text-xs">{fiscal.etaLongId}</span></Row>}
            {fiscal.qrImageDataUrl && <div className="text-xs">{copy.scanToVerify}</div>}
          </div>
        </section>
      )}
    </Shell>
  );
}

/** What to pack and where it goes. Deliberately carries NO prices: it travels
 *  with the goods and is read by whoever opens the bag. */
export function PackingSlipDocument({ model }: { model: PrintModel }) {
  const { copy } = model;
  return (
    <Shell model={model}>
      <Header model={model} title={copy.packingSlip} />
      <Parties model={model} />
      {model.customerNote && (
        <section className="mb-3 border border-black p-2 text-sm">
          <div className="font-semibold">{copy.customerNote}</div>
          <div className="whitespace-pre-wrap">{model.customerNote}</div>
        </section>
      )}
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-y border-black">
            <th className="w-16 px-2 py-1.5 text-start">{copy.packed}</th>
            <th className="w-16 px-2 py-1.5 text-end">{copy.quantity}</th>
            <th className="px-2 py-1.5 text-start">{copy.item}</th>
          </tr>
        </thead>
        <tbody>
          {model.lines.map((l) => (
            <tr key={l.id}>
              <td className={cell}><span className="inline-block size-4 border border-black" aria-hidden="true" /></td>
              <td className={`${cell} text-end font-mono text-base font-bold`}>{l.quantity}</td>
              <td className={cell}>
                <div>{l.name}</div>
                {l.detail && <div className="text-xs">{l.detail}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-3 text-sm font-semibold">{copy.itemsToPack}: <span dir="ltr" className="font-mono">{model.itemCount}</span></div>
    </Shell>
  );
}
