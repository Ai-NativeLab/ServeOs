import Link from "next/link";
import { notFound } from "next/navigation";
import { requireLoyaltyViewPermission } from "../../loyalty-permission";
import { getWalletLedger } from "@/server/loyalty";
import { isUuid } from "@/lib/uuid";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Card } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";

const TYPE_LABEL: Record<string, string> = {
  issue: "Issued (refund)", earn: "Earned", redeem: "Redeemed", return: "Given back", reverse: "Reversed (refund/cancel)",
  expire: "Expired", adjust: "Adjusted",
};

/** One wallet's append-only ledger (G13): every entry, newest first. */
export default async function WalletLedgerPage({ params }: { params: Promise<{ walletId: string }> }) {
  const ctx = await requireLoyaltyViewPermission();
  const { walletId } = await params;
  if (!isUuid(walletId)) notFound();
  const wallet = await getWalletLedger(ctx.tenantId, walletId);
  if (!wallet) notFound();
  const b = wallet.balance;
  return (
    <>
      <PageHeader eyebrow="Loyalty" title={wallet.phone} description="Every change to this number's store credit and points."
        action={<Link href="/dashboard/loyalty" className="text-sm font-medium text-primary hover:underline">← All balances</Link>} />
      <div className="mb-6 grid gap-3 md:grid-cols-3">
        <Card className="p-4"><div className="text-xs text-muted-foreground">Store credit (spendable)</div><div className="mt-1 font-mono text-xl">{(b.creditMinor / 100).toFixed(2)}</div></Card>
        <Card className="p-4"><div className="text-xs text-muted-foreground">Points (spendable)</div><div className="mt-1 font-mono text-xl">{b.points}</div></Card>
        <Card className="p-4"><div className="text-xs text-muted-foreground">Held by a till</div><div className="mt-1 font-mono text-xl">{(b.heldCreditMinor / 100).toFixed(2)} · {b.heldPoints} pts</div></Card>
      </div>
      <Card className="p-4">
        <Table>
          <TableHeader><TableRow><TableHead>When</TableHead><TableHead>What</TableHead><TableHead className="text-right">Amount</TableHead><TableHead>Order / note</TableHead></TableRow></TableHeader>
          <TableBody>
            {wallet.entries.map((e) => (
              <TableRow key={e.id}>
                <TableCell className="text-xs">{e.createdAt.toLocaleString()}</TableCell>
                <TableCell>{TYPE_LABEL[e.entryType] ?? e.entryType} · {e.currency === "credit" ? "credit" : "points"}</TableCell>
                <TableCell className="text-right font-mono">{e.amount}{e.valueAmount ? ` (${e.valueAmount})` : ""}</TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {e.orderId ? <Link href={`/dashboard/orders/${e.orderId}`} className="text-primary hover:underline">Order</Link> : null}
                  {e.reason ? ` ${e.reason}` : ""}
                  {e.expiresAt && Number(e.amount) > 0 ? ` · expires ${e.expiresAt.toLocaleDateString()}` : ""}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </>
  );
}
