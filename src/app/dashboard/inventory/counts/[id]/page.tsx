import Link from "next/link";
import { notFound } from "next/navigation";
import { requireInventoryPermission } from "../../../inventory-permission";
import { getCountSheet, type CountSheetFilter } from "@/server/inventory/read";
import { isUuid } from "@/lib/uuid";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Button } from "@/components/ui/button";
import { CountSheetScreen } from "../CountSheetScreen";
import { CountRecord } from "../CountRecord";
import {
  saveCountAction, reviewCountAction, completeCountAction, recountLineAction, addNewItemsAction, cancelCountAction,
} from "../actions";

const FILTERS: readonly CountSheetFilter[] = ["all", "review", "uncounted", "counted"];

/** `params` and `searchParams` are promises in this Next version and must be awaited. */
export default async function StockCountPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const ctx = await requireInventoryPermission("inventory:count");
  const { id } = await params;
  const query = await searchParams;
  const filter = FILTERS.find((f) => f === query.filter) ?? "all";
  // A non-uuid can name no count, and would reach Postgres as a type error.
  // A junk page number is NaN, which the read treats as page one.
  const q = typeof query.q === "string" ? query.q : "";
  const sheet = isUuid(id) ? await getCountSheet(ctx.tenantId, id, { page: Number(query.page), filter, q }) : null;
  if (!sheet) notFound();

  const { count, locationName, branchName, rows, totals, page, pageSize, totalRows } = sheet;
  // The branch is part of the name: every branch has a "Kitchen".
  const title = `${branchName} — ${locationName}`;
  const back = (
    <Button asChild variant="outline" size="sm">
      <Link href="/dashboard/inventory/counts">All counts</Link>
    </Button>
  );

  if (count.status !== "open") {
    const lastPage = Math.max(1, Math.ceil(totalRows / pageSize));
    return (
      <>
        <PageHeader
          eyebrow="Stock count"
          title={title}
          description={count.status === "committed" && count.committedAt
            ? `Completed ${count.committedAt.toLocaleString()}. The variances below were posted to the stock ledger.`
            : `Cancelled${count.cancelledAt ? ` ${count.cancelledAt.toLocaleString()}` : ""}. Nothing was posted to the stock ledger; the figures below are what had been counted.`}
          action={back}
        />
        {rows.length === 0
          ? <EmptyState title="Nothing was counted" description="This count was closed before any item was counted." />
          : <CountRecord rows={rows} />}
        {lastPage > 1 && (
          <div className="mt-3 flex items-center justify-end gap-3 text-sm">
            {page > 1 && <Button asChild variant="outline" size="sm"><Link href={`?page=${page - 1}`}>Previous</Link></Button>}
            <span className="text-muted-foreground">Page {page} of {lastPage}</span>
            {page < lastPage && <Button asChild variant="outline" size="sm"><Link href={`?page=${page + 1}`}>Next</Link></Button>}
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <PageHeader
        eyebrow="Stock count"
        title={title}
        description={`Started ${count.startedAt.toLocaleString()}. Enter what is on the shelf; nothing changes in stock until you complete the count.`}
        action={back}
      />
      {totals.lines === 0 && totals.newItems === 0 ? (
        <EmptyState title="No items to count" description="Create the items you hold first, then start the count again." />
      ) : (
        <CountSheetScreen
          rows={rows}
          totals={totals}
          page={page}
          pageSize={pageSize}
          totalRows={totalRows}
          filter={filter}
          query={q.trim()}
          currency={ctx.tenant.currency}
          saveAction={saveCountAction.bind(null, count.id)}
          reviewAction={reviewCountAction.bind(null, count.id)}
          completeAction={completeCountAction.bind(null, count.id)}
          recountAction={recountLineAction.bind(null, count.id)}
          addNewItemsAction={addNewItemsAction.bind(null, count.id)}
          cancelAction={cancelCountAction.bind(null, count.id)}
        />
      )}
    </>
  );
}
