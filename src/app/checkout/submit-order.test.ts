import { describe, it, expect, vi } from "vitest";
import { submitCheckoutOrder } from "./submit-order";
import { checkoutEmailPayload } from "./checkout-email";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const orderBody = { slug: "demo-pharmacy", branchId: "b-1", customerName: "Ahmed", lines: [] };

/** Pulls the parsed JSON body of the /api/orders call out of a fetch spy. */
function orderPost(fetchImpl: ReturnType<typeof vi.fn>) {
  const call = fetchImpl.mock.calls.find(([url]) => url === "/api/orders");
  return JSON.parse(String(call![1].body)) as Record<string, unknown>;
}

describe("submitCheckoutOrder (#187 review: Rx id on the FIRST submit)", () => {
  it("uploads the prescription and sends its id with the very same order POST", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json(201, { id: "rx-123" }))
      .mockResolvedValueOnce(json(201, { statusToken: "tok", orderNumber: 7 }));

    const out = await submitCheckoutOrder({
      rxFile: new File(["%PDF"], "script.pdf", { type: "application/pdf" }),
      rxUploadedId: null,
      body: orderBody,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl.mock.calls[0][0]).toBe("/api/prescriptions");
    expect(orderPost(fetchImpl).prescriptionId).toBe("rx-123");
    expect(out).toMatchObject({ kind: "response", ok: true, prescriptionId: "rx-123" });
  });

  it("reuses an earlier upload instead of uploading again", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(201, { statusToken: "tok" }));

    await submitCheckoutOrder({
      rxFile: new File(["%PDF"], "script.pdf"),
      rxUploadedId: "rx-earlier",
      body: orderBody,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(orderPost(fetchImpl).prescriptionId).toBe("rx-earlier");
  });

  it("stops before the order when the upload is refused", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(413, { error: "File too large" }));

    const out = await submitCheckoutOrder({
      rxFile: new File(["x"], "big.jpg"),
      rxUploadedId: null,
      body: orderBody,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(out).toEqual({ kind: "upload_failed", error: "File too large" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends no prescriptionId for a basket without one", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(422, { error: "nope", code: "out_of_stock" }));

    const out = await submitCheckoutOrder({
      rxFile: null, rxUploadedId: null, body: orderBody, fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(orderPost(fetchImpl)).not.toHaveProperty("prescriptionId");
    expect(out).toMatchObject({ kind: "response", ok: false, data: { code: "out_of_stock" } });
  });
});

describe("submitCheckoutOrder: the fiscal tax-receipt email", () => {
  // The body is built in CheckoutForm exactly like this: the email fragment is
  // spread in, so a fiscal tenant's address must survive into the POST body.
  it("sends customerEmail with the order when a fiscal tenant's customer gave one", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(201, { statusToken: "tok", orderNumber: 1 }));

    await submitCheckoutOrder({
      rxFile: null,
      rxUploadedId: null,
      body: { ...orderBody, ...checkoutEmailPayload(true, "buyer@example.com") },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(orderPost(fetchImpl).customerEmail).toBe("buyer@example.com");
  });

  it("sends the email alongside a freshly uploaded prescription id", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json(201, { id: "rx-9" }))
      .mockResolvedValueOnce(json(201, { statusToken: "tok", orderNumber: 2 }));

    await submitCheckoutOrder({
      rxFile: new File(["%PDF"], "script.pdf"),
      rxUploadedId: null,
      body: { ...orderBody, ...checkoutEmailPayload(true, "buyer@example.com") },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(orderPost(fetchImpl)).toMatchObject({ customerEmail: "buyer@example.com", prescriptionId: "rx-9" });
  });

  it("sends no customerEmail key for a non-fiscal tenant", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(201, { statusToken: "tok", orderNumber: 3 }));

    await submitCheckoutOrder({
      rxFile: null,
      rxUploadedId: null,
      body: { ...orderBody, ...checkoutEmailPayload(false, "buyer@example.com") },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(orderPost(fetchImpl)).not.toHaveProperty("customerEmail");
  });
});

describe("submitCheckoutOrder passes the upload's error code on", () => {
  it("so the form can word the refusal in the shopper's language", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(400, { error: "File is too large (max 8 MB)", code: "rx_too_large" }));
    const out = await submitCheckoutOrder({
      rxFile: new File(["x"], "big.jpg"), rxUploadedId: null, body: orderBody,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out).toEqual({ kind: "upload_failed", error: "File is too large (max 8 MB)", code: "rx_too_large" });
  });
});

describe("submitCheckoutOrder with a payment receipt (R4)", () => {
  const receipt = () => new File([new Uint8Array([0xff, 0xd8, 0xff]) as BlobPart], "receipt.jpg", { type: "image/jpeg" });
  const ID = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";
  const OLD = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";

  it("uploads the screenshot first and sends its id — never a URL — with the order", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json(200, { id: ID }))
      .mockResolvedValueOnce(json(201, { statusToken: "tok", orderNumber: 7 }));

    const out = await submitCheckoutOrder({
      rxFile: null, rxUploadedId: null, proofFile: receipt(), proofUploadedId: null,
      body: { ...orderBody, paymentMethod: "vodafone_cash", paymentReference: "VC-1" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl.mock.calls[0][0]).toBe("/api/payment-proof");
    const form = fetchImpl.mock.calls[0][1].body as FormData;
    expect(form.get("file")).toBeInstanceOf(File);
    expect(form.get("replaces")).toBeNull();
    expect(orderPost(fetchImpl).paymentProofId).toBe(ID);
    expect(orderPost(fetchImpl)).not.toHaveProperty("paymentProofUrl");
    expect(out).toMatchObject({ kind: "response", ok: true, paymentProofId: ID });
  });

  it("reuses a screenshot uploaded on an earlier attempt instead of uploading it again", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(201, { statusToken: "tok" }));
    await submitCheckoutOrder({
      rxFile: null, rxUploadedId: null, proofFile: receipt(), proofUploadedId: ID,
      body: orderBody, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(orderPost(fetchImpl).paymentProofId).toBe(ID);
  });

  it("tells the server which earlier upload a new screenshot replaces", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json(200, { id: ID }))
      .mockResolvedValueOnce(json(201, { statusToken: "tok" }));
    await submitCheckoutOrder({
      rxFile: null, rxUploadedId: null, proofFile: receipt(), proofUploadedId: null, proofReplacesId: OLD,
      body: orderBody, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect((fetchImpl.mock.calls[0][1].body as FormData).get("replaces")).toBe(OLD);
    expect(orderPost(fetchImpl).paymentProofId).toBe(ID);
  });

  it("stops before the order when the screenshot is refused, with the server's reason and code", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(415, { error: "Please upload a JPG, PNG or WebP image.", code: "unsupported_type" }));
    const out = await submitCheckoutOrder({
      rxFile: null, rxUploadedId: null, proofFile: receipt(), proofUploadedId: null,
      body: orderBody, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out).toEqual({ kind: "proof_upload_failed", error: "Please upload a JPG, PNG or WebP image.", code: "unsupported_type" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // The platform answers an oversize request itself, with a body that is not
  // our JSON: the form must still get a failure it can put words to.
  it("treats a non-JSON refusal (a platform 413) as a failed upload, not a crash", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response("Request Entity Too Large", { status: 413 }));
    const out = await submitCheckoutOrder({
      rxFile: null, rxUploadedId: null, proofFile: receipt(), proofUploadedId: null,
      body: orderBody, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out).toEqual({ kind: "proof_upload_failed", error: null, code: "too_large" });
  });

  it("sends no receipt field at all when the customer attached none", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(201, { statusToken: "tok" }));
    await submitCheckoutOrder({ rxFile: null, rxUploadedId: null, body: orderBody, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(orderPost(fetchImpl)).not.toHaveProperty("paymentProofId");
  });

  it("uploads a prescription and a receipt in the same submit", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json(201, { id: "rx-1" }))
      .mockResolvedValueOnce(json(200, { id: ID }))
      .mockResolvedValueOnce(json(201, { statusToken: "tok" }));
    await submitCheckoutOrder({
      rxFile: new File(["%PDF"], "script.pdf", { type: "application/pdf" }), rxUploadedId: null,
      proofFile: receipt(), proofUploadedId: null,
      body: orderBody, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const sent = orderPost(fetchImpl);
    expect(sent.prescriptionId).toBe("rx-1");
    expect(sent.paymentProofId).toBe(ID);
  });
});
