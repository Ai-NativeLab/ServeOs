import { NextRequest, NextResponse } from "next/server";
import { ingestGatewayWebhook, MAX_WEBHOOK_BYTES } from "@/server/payments/gateway/webhook";
import { fakeProviderAllowed } from "@/server/payments/gateway/registry";
import type { GatewayProvider } from "@/server/payments/gateway/types";

/**
 * A merchant's gateway account posts its transaction callbacks here (#49).
 * Unauthenticated by session — the signature, verified with the merchant's own
 * HMAC secret, is the authentication. Every decision is in
 * `ingestGatewayWebhook`; this only bounds the input and maps the answer.
 *
 * Nothing about the request is logged: the body carries payer data.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (provider !== "paymob" && !(provider === "fake" && fakeProviderAllowed())) {
    return new NextResponse(null, { status: 404 });
  }
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_WEBHOOK_BYTES) return NextResponse.json({ ok: false }, { status: 413 });
  // RAW text: parsed once, inside the service, after the size check.
  const body = await req.text();
  if (body.length > MAX_WEBHOOK_BYTES) return NextResponse.json({ ok: false }, { status: 413 });

  const result = await ingestGatewayWebhook(provider as GatewayProvider, { body, query: req.nextUrl.searchParams });
  return NextResponse.json({ ok: result.http === 200, outcome: result.outcome }, { status: result.http });
}
