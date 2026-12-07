import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { revealExitOffer } from "@/server/conversion";
import { headersFingerprint } from "@/server/audit/fingerprint";

/**
 * The exit offer's code (conversion spec §5, review #237), asked for by the
 * checkout once the offer fires — never rendered into the page. Keyed by the
 * tab's checkout session and rate-limited per session and client address;
 * anything but a live offer answers 404 with no detail.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { slug?: unknown; branchId?: unknown; session?: unknown } | null;
  const slug = req.headers.get("x-tenant-slug") ?? (typeof body?.slug === "string" ? body.slug : null);
  if (!slug || typeof body?.branchId !== "string" || typeof body?.session !== "string") {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const res = await revealExitOffer(tenant.id, {
    branchId: body.branchId, session: body.session, ip: headersFingerprint(req.headers).ip,
  });
  const noStore = { "Cache-Control": "no-store" };
  if (res.ok) return NextResponse.json({ code: res.code }, { headers: noStore });
  if (res.reason === "too_many_attempts") return NextResponse.json({ error: "too_many_attempts" }, { status: 429, headers: noStore });
  return NextResponse.json({ error: "unavailable" }, { status: res.reason === "invalid" ? 400 : 404, headers: noStore });
}
