import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug } from "@/server/tenancy";
import { cancelOrderByToken } from "@/server/ordering/service";
import { webFingerprint } from "@/server/audit/fingerprint";
import { DomainError } from "@/shared/errors";

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const url = new URL(req.url);
  const slug = req.headers.get("x-tenant-slug") ?? url.searchParams.get("slug");
  const locale = url.searchParams.get("locale") === "ar" ? "ar" : "en";
  if (!slug) return NextResponse.json({ error: "slug is required", code: "invalid_request" }, { status: 400 });

  const tenant = await getTenantBySlug(slug);
  if (!tenant) return NextResponse.json({ error: "Not found", code: "not_found" }, { status: 404 });

  try {
    const order = await cancelOrderByToken(tenant.id, token, { fingerprint: webFingerprint(req) });
    return NextResponse.json({ status: order.status });
  } catch (e) {
    if (e instanceof DomainError) {
      return NextResponse.json({ error: e.messageFor(locale), code: e.code }, { status: 422 });
    }
    console.error("cancelOrderByToken failed", { tenantId: tenant.id, error: e });
    return NextResponse.json({ error: "Something went wrong", code: "server_error" }, { status: 500 });
  }
}
