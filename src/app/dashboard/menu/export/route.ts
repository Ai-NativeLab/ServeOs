import { requireMenuPermission } from "../../menu-permission";
import { exportCatalogCsv } from "@/server/catalog/import-export";
import { getTenantById } from "@/server/tenancy";

/**
 * G9: the catalog as a CSV download (UTF-8 with a byte-order mark so Excel
 * shows Arabic). Same permission as the menu screens; the redirect helpers
 * work in a route handler, so an expired session lands on the login page.
 */
export async function GET() {
  const ctx = await requireMenuPermission();
  const [csv, tenant] = await Promise.all([exportCatalogCsv(ctx.tenantId), getTenantById(ctx.tenantId)]);
  const date = new Date().toISOString().slice(0, 10);
  const slug = (tenant?.slug ?? "catalog").replace(/[^a-z0-9-]/gi, "");
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${slug}-catalog-${date}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
