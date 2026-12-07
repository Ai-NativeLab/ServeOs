/**
 * The network half of the checkout submit: upload the prescription and the
 * payment receipt when one is still pending, then POST the order carrying the
 * id each upload returned.
 *
 * Lives outside CheckoutForm so the id hand-off is testable without a DOM —
 * and so it is a plain local value. Reading it back from React state in the
 * same submit (#187 review) sent `prescriptionId: undefined` on the first
 * attempt, because a state setter does not update the closure that called it.
 */
export type CheckoutOrderBody = Record<string, unknown>;

export type CheckoutSubmitOutcome =
  | { kind: "upload_failed"; error: string; code?: string }
  /** The payment receipt was refused; `error` is the server's localized reason, if it gave one. */
  | { kind: "proof_upload_failed"; error: string | null; code?: string }
  | {
      kind: "response";
      ok: boolean;
      /** `sentTo`: the masked number a phone code went to (G6, `phone_confirmation_required`). */
      data: { error?: string; code?: string; statusToken?: string; orderNumber?: number; sentTo?: string };
      /** The prescription this order claimed (fresh upload or earlier one), or null. */
      prescriptionId: string | null;
      /** The receipt upload this order named (fresh upload or earlier one), or null. */
      paymentProofId: string | null;
    };

export async function submitCheckoutOrder(input: {
  /** A prescription file still to upload, or null when there is none to send. */
  rxFile: File | null;
  /** A prescription already uploaded for this basket on an earlier attempt. */
  rxUploadedId: string | null;
  /** A payment receipt image still to upload, or null/absent when there is none. */
  proofFile?: File | null;
  /** The id of a receipt already uploaded for this order on an earlier attempt. */
  proofUploadedId?: string | null;
  /** An earlier upload the shopper has since swapped for `proofFile`; the
   *  server marks it replaced so its file can be deleted. */
  proofReplacesId?: string | null;
  /** Everything the order POST carries except `prescriptionId` and `paymentProofId`. */
  body: CheckoutOrderBody;
  fetchImpl?: typeof fetch;
}): Promise<CheckoutSubmitOutcome> {
  const doFetch = input.fetchImpl ?? fetch;
  let prescriptionId = input.rxUploadedId;

  if (input.rxFile && !prescriptionId) {
    const fd = new FormData();
    fd.append("file", input.rxFile);
    const rxRes = await doFetch("/api/prescriptions", { method: "POST", body: fd });
    if (!rxRes.ok) {
      const rxData = (await rxRes.json().catch(() => ({}))) as { error?: string; code?: string };
      return { kind: "upload_failed", error: rxData.error ?? "Failed to upload prescription", ...(rxData.code && { code: rxData.code }) };
    }
    prescriptionId = ((await rxRes.json()) as { id: string }).id;
  }

  // Same hand-off as the prescription above, and for the same reason: the id
  // is a local value, so the order POST of THIS submit carries it.
  let paymentProofId = input.proofUploadedId ?? null;
  if (input.proofFile && !paymentProofId) {
    const fd = new FormData();
    fd.append("file", input.proofFile);
    if (input.proofReplacesId) fd.append("replaces", input.proofReplacesId);
    const proofRes = await doFetch("/api/payment-proof", { method: "POST", body: fd });
    const proofData = (await proofRes.json().catch(() => ({}))) as { id?: string; error?: string; code?: string };
    if (!proofRes.ok || !proofData.id) {
      // A 413 with no JSON is the hosting platform refusing the body itself.
      const code = proofData.code ?? (proofRes.status === 413 ? "too_large" : undefined);
      return { kind: "proof_upload_failed", error: proofData.error ?? null, ...(code && { code }) };
    }
    paymentProofId = proofData.id;
  }

  const res = await doFetch("/api/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...input.body,
      prescriptionId: prescriptionId ?? undefined,
      paymentProofId: paymentProofId ?? undefined,
    }),
  });
  const data = (await res.json()) as Extract<CheckoutSubmitOutcome, { kind: "response" }>["data"];
  return { kind: "response", ok: res.ok, data, prescriptionId, paymentProofId };
}
