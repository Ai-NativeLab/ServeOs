import { signedProofUrl } from "@/server/payments/offline/proof-storage";
import { isHttpUrl } from "@/lib/safe-url";

export type ProofView =
  | { kind: "image"; url: string }
  /** A receipt is on file but storage would not sign it just now. */
  | { kind: "unavailable" }
  | { kind: "link"; url: string }
  | { kind: "none" };

/**
 * How the payments queue shows an order's receipt.
 *
 * A receipt is a private object; the only thing ever rendered is a signed URL
 * minted for this page view, which expires in minutes. A row from before
 * uploads existed may carry a free-text http(s) link instead — that is never
 * embedded (an `<img>` would fetch an arbitrary address the moment the queue
 * opened); it stays a link the merchant chooses to click.
 */
export function proofView(input: { path: string | null; signedUrl: string | null; legacyUrl: string | null }): ProofView {
  if (input.path) return input.signedUrl ? { kind: "image", url: input.signedUrl } : { kind: "unavailable" };
  return isHttpUrl(input.legacyUrl) ? { kind: "link", url: input.legacyUrl! } : { kind: "none" };
}

/**
 * Signs every receipt in a list of orders for `tenantId` — the VIEWER's
 * tenant, from their dashboard session. Call it only after the payments
 * permission check: a signed URL is the access grant.
 */
export async function resolveProofViews(
  tenantId: string,
  orders: { id: string; paymentProofPath: string | null; paymentProofUrl: string | null }[],
  fetchImpl?: typeof fetch,
): Promise<Map<string, ProofView>> {
  const views = await Promise.all(orders.map(async (o) => {
    const signedUrl = o.paymentProofPath ? await signedProofUrl(tenantId, o.paymentProofPath, fetchImpl) : null;
    return [o.id, proofView({ path: o.paymentProofPath, signedUrl, legacyUrl: o.paymentProofUrl })] as const;
  }));
  return new Map(views);
}
