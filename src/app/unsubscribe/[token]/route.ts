import { NextResponse, type NextRequest } from "next/server";
import { getTenantBySlug } from "@/server/tenancy";
import { unsubscribeByToken } from "@/server/messaging";
import { UNSUBSCRIBE_COPY } from "./unsubscribe-copy";

/**
 * One-click unsubscribe from a store's MARKETING emails (#229) — no login: the
 * token in the link is the credential, and the store is the host it was
 * opened on (the proxy's `x-tenant-slug`), so a token is only ever looked up
 * inside its own store's rows.
 *
 * GET is the link a person clicks; it unsubscribes at once rather than asking
 * them to confirm. A link scanner opening it unsubscribes too — erring towards
 * sending fewer offers is the safe direction. POST is RFC 8058's
 * `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, which mail clients send.
 * Emails about the customer's own orders are not affected.
 */
type Ctx = { params: Promise<{ token: string }> };

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function apply(req: NextRequest, ctx: Ctx) {
  const { token } = await ctx.params;
  const slug = req.headers.get("x-tenant-slug");
  const tenant = slug ? await getTenantBySlug(slug) : null;
  if (!tenant) return { ok: false as const, store: "" };
  const result = await unsubscribeByToken(tenant.id, token);
  return { ok: result.status !== "unknown", store: tenant.name };
}

function page(ok: boolean, store: string): string {
  const c = ok ? UNSUBSCRIBE_COPY.done : UNSUBSCRIBE_COPY.unknown;
  const fill = (s: string) => escapeHtml(s.replaceAll("{store}", store));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${fill(c.en.title)}</title></head>
<body style="font-family:sans-serif;background:#FBF7F2;margin:0;padding:24px;">
<main style="max-width:480px;margin:40px auto;background:#fff;border:1px solid #E9E0D6;border-radius:12px;padding:24px;">
<h1 style="font-size:20px;margin:0 0 8px;">${fill(c.en.title)}</h1><p>${fill(c.en.body)}</p>
<div dir="rtl" lang="ar"><h2 style="font-size:18px;margin:16px 0 8px;">${fill(c.ar.title)}</h2><p>${fill(c.ar.body)}</p></div>
</main></body></html>`;
}

export async function GET(req: NextRequest, ctx: Ctx) {
  const r = await apply(req, ctx);
  return new NextResponse(page(r.ok, r.store), {
    status: r.ok ? 200 : 404,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function POST(req: NextRequest, ctx: Ctx) {
  const r = await apply(req, ctx);
  return NextResponse.json({ ok: r.ok }, { status: r.ok ? 200 : 404 });
}
