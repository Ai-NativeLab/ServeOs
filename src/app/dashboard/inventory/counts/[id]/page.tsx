import Link from "next/link";
import { notFound } from "next/navigation";
import { requireInventoryPermission } from "../../../inventory-permission";
import { getCountSheet } from "@/server/inventory/read";
import { isUuid } from "@/lib/uuid";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Button } from "@/components/ui/button";
import { CountSheet } from "../CountSheet";
import { CountRecord } from "../CountRecord";
import { saveCountAction, completeCountAction } from "../actions";

/** `params` is a promise in this Next version and must be awaited. */
export default async function StockCountPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireInventoryPermission("inventory:count");
  const { id } = await params;
  // A non-uuid can name no count, and would reach Postgres as a type error.
  const sheet = isUuid(id) ? await getCountSheet(ctx.tenantId, id) : null;
  if (!sheet) notFound();

  const { count, locationName, rows } = sheet;
  const back = (
    <Button asChild variant="outline" size="sm">
      <Link href="/dashboard/inventory/counts">All counts</Link>
    </Button>
  );

  if (count.status !== "open") {
    return (
      <>
        <PageHeader
          eyebrow="Stock count"
          title={locationName}
          description={count.committedAt
            ? `Completed ${count.committedAt.toLocaleString()}. The variances below were posted to the stock ledger.`
            : "This count was closed without posting."}
          action={back}
        />
        <CountRecord rows={rows} />
      </>
    );
  }

  return (
    <>
      <PageHeader
        eyebrow="Stock count"
        title={locationName}
        description={`Started ${count.startedAt.toLocaleString()}. Enter what is on the shelf; nothing changes in stock until you complete the count.`}
        action={back}
      />
      {rows.length === 0 ? (
        <EmptyState title="No items to count" description="Create the items you hold first, then start the count again." />
      ) : (
        <CountSheet
          rows={rows}
          saveAction={saveCountAction.bind(null, count.id)}
          completeAction={completeCountAction.bind(null, count.id)}
        />
      )}
    </>
  );
}
