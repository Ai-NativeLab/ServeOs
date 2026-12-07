import { headers } from "next/headers";
import { resolveOrdersContext } from "@/app/dashboard/orders-permission";
import { parseOrderSearchParams } from "@/server/ordering/search";
import { exportOrdersCsv, planOrdersExport, EXPORTED_ORDER_FIELDS } from "@/server/ordering/export";
import { recordOrdersExport } from "@/server/audit/read-events";
import { headersFingerprint } from "@/server/audit/fingerprint";

/**
 * GET /api/dashboard/orders/export?<the list's own query string>
 *
 * The filtered order list as a CSV download. `orders:export` (owner, manager).
 *
 * ORDER OF OPERATIONS IS THE POINT:
 *   1. gate — an unauthorised caller gets a status, never a byte of data;
 *   2. plan — will the row cap cut this short? (a bounded count);
 *   3. LOG — `data.exported` is written before the first byte is sent, so an
 *      export that is started is an export that is on record, even if the
 *      browser abandons the download halfway;
 *   4. stream — batches by keyset, so a 10,000-row file never sits in memory.
 */
export async function GET(req: Request): Promise<Response> {
  const { ctx, denied } = await resolveOrdersContext("orders:export");
  if (denied) return denied;

  const url = new URL(req.url);
  const raw: Record<string, string[]> = {};
  for (const [k, v] of url.searchParams) (raw[k] ??= []).push(v);
  const filters = parseOrderSearchParams(raw);
  const timezone = ctx.tenant?.timezone ?? "Africa/Cairo";

  const plan = await planOrdersExport(ctx.tenantId, filters, { timezone });
  await recordOrdersExport(
    ctx.tenantId,
    { filters, rowCap: plan.rowCap, truncated: plan.truncated, fields: EXPORTED_ORDER_FIELDS },
    { actorUserId: ctx.user.id, actorType: "user", roleKey: ctx.roleKeys[0] ?? null, fingerprint: headersFingerprint(await headers()) },
  );

  const rows = exportOrdersCsv(ctx.tenantId, filters, { timezone });
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await rows.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(value));
      } catch (e) {
        // Headers are already sent, so there is no status left to change. The
        // stream is errored so the download fails visibly instead of ending as
        // a short file that looks complete.
        console.error("orders export failed mid-stream", e);
        controller.error(e);
      }
    },
    async cancel() {
      await rows.return(undefined);
    },
  });

  const day = new Date().toISOString().slice(0, 10);
  // A truncated file says so in its NAME as well as in its last row: the name
  // is what sits in the downloads bar and in the email it gets attached to.
  const filename = plan.truncated ? `orders-${day}-first-${plan.rowCap}-rows.csv` : `orders-${day}.csv`;
  return new Response(stream, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Export-Truncated": String(plan.truncated),
    },
  });
}
