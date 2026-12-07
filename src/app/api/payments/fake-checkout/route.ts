import { NextRequest, NextResponse } from "next/server";
import { fakeProviderAllowed } from "@/server/payments/gateway/registry";
import { resolveGatewayTenant, loadTenantGateway } from "@/server/payments/gateway/config";
import { ingestGatewayWebhook } from "@/server/payments/gateway/webhook";
import { FakeGateway } from "@/server/payments/gateway/fake-gateway";

/**
 * A stand-in for Paymob's hosted checkout, for local end-to-end runs ONLY
 * (#49). It exists when `fakeProviderAllowed()` — never in production — and
 * 404s otherwise. "Pay" and "Decline" deliver a signed callback through the
 * real webhook path (`ingestGatewayWebhook`), then send the browser back to the
 * order page, exactly the round trip Paymob makes.
 */

function notFound() {
  return new NextResponse(null, { status: 404 });
}

/** The return URL must be a page on one of OUR hosts — never an open redirect, even in a test tool. */
function safeReturn(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const root = (process.env.ROOT_DOMAIN ?? "serveos.localhost").split(":")[0];
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !(u.hostname === root || u.hostname.endsWith(`.${root}`))) return null;
    return u.toString();
  } catch {
    return null;
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function GET(req: NextRequest) {
  if (!fakeProviderAllowed()) return notFound();
  const q = req.nextUrl.searchParams;
  const amount = Number(q.get("amount") ?? "0") / 100;
  const qs = esc(q.toString());
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Fake payment (test only)</title></head>
<body style="font-family:system-ui;max-width:28rem;margin:3rem auto">
<h1>Fake payment — test only</h1>
<p>Amount: <strong data-testid="fake-amount">${esc(amount.toFixed(2))} ${esc(q.get("currency") ?? "")}</strong></p>
<form method="post" action="/api/payments/fake-checkout?${qs}"><input type="hidden" name="outcome" value="pay"><button type="submit">Pay (test)</button></form>
<form method="post" action="/api/payments/fake-checkout?${qs}"><input type="hidden" name="outcome" value="decline"><button type="submit">Decline (test)</button></form>
</body></html>`;
  return new NextResponse(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

export async function POST(req: NextRequest) {
  if (!fakeProviderAllowed()) return notFound();
  const q = req.nextUrl.searchParams;
  const account = q.get("account") ?? "";
  const gatewayOrderId = q.get("order") ?? "";
  const amountMinor = Number(q.get("amount"));
  const back = safeReturn(q.get("return"));
  if (!/^\d+$/.test(account) || !/^\d+$/.test(gatewayOrderId) || !Number.isSafeInteger(amountMinor) || !back) return notFound();

  const tenantId = await resolveGatewayTenant("fake", account);
  const conn = tenantId ? await loadTenantGateway(tenantId) : null;
  if (!conn || !(conn.gateway instanceof FakeGateway)) return notFound();

  const outcome = String((await req.formData()).get("outcome") ?? "");
  // A fake connection in live mode pays like a live one (the fake never exists in production).
  const callback = conn.gateway.callback({ gatewayOrderId, amountMinor, currency: q.get("currency") ?? "EGP", success: outcome === "pay", isLive: conn.config.mode === "live" });
  await ingestGatewayWebhook("fake", callback);
  return NextResponse.redirect(back, 303);
}
