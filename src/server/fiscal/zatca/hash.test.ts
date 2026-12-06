import { describe, it, expect } from "vitest";
import { invoiceHash } from "./hash";
import { officialSample } from "./test-support/official-samples";

/**
 * The expected values are the `ds:DigestValue` of each official sample's
 * invoice reference — and, for the two request samples, the `invoiceHash` the
 * OpenAPI example sends beside the document. Reproducing them is the proof that
 * the remove-three-elements + C14N 1.1 + SHA-256 pipeline is ZATCA's.
 */
const OFFICIAL_HASHES = [
  ["reporting-request-simplified-invoice.xml", "vLGQoYNoM3tf1XAxKpoNTSz/8pkdidXy47HWh0VQmu8="],
  ["clearance-request-standard-invoice.xml", "V4U5qlZ3yXQ/Si1AC/R8SLc3F+iNy27wdVe8IWRqFAQ="],
  ["clearance-response-200-cleared.xml", "f+0WCqnPkInI+eL9G3LAry12fTPf+toC9UX07F4fI+s="],
  ["clearance-response-202-cleared-with-warnings.xml", "kE/8CgD0qXeFgDsOQVsO9VesvuLaV19hYTxdmyJoa88="],
  ["clearance-response-208-previously-submitted.xml", "f+0WCqnPkInI+eL9G3LAry12fTPf+toC9UX07F4fI+s="],
] as const;

describe("invoiceHash", () => {
  it.each(OFFICIAL_HASHES)("reproduces the official digest of %s", (file, expected) => {
    expect(invoiceHash(officialSample(file))).toBe(expected);
  });
});
