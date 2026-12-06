import { describe, it, expect } from "vitest";
import { GENESIS_PREVIOUS_INVOICE_HASH, nextChainLink } from "./chain";
import { OFFICIAL_SAMPLE_FILES, officialSample } from "./test-support/official-samples";

describe("invoice counter and previous-invoice-hash chain", () => {
  it.each(OFFICIAL_SAMPLE_FILES)("uses the genesis hash %s carries as its PIH", (file) => {
    const pih = /<cbc:ID>PIH<\/cbc:ID>[\s\S]*?<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)</.exec(officialSample(file))![1];
    expect(GENESIS_PREVIOUS_INVOICE_HASH).toBe(pih);
  });

  it("starts a sequence at counter 1 chained to the genesis hash", () => {
    expect(nextChainLink({ lastIcv: 0, lastInvoiceHash: null }))
      .toEqual({ icv: 1, previousInvoiceHash: GENESIS_PREVIOUS_INVOICE_HASH });
  });

  it("chains each document to the hash of the one generated before it", () => {
    expect(nextChainLink({ lastIcv: 41, lastInvoiceHash: "vLGQoYNoM3tf1XAxKpoNTSz/8pkdidXy47HWh0VQmu8=" }))
      .toEqual({ icv: 42, previousInvoiceHash: "vLGQoYNoM3tf1XAxKpoNTSz/8pkdidXy47HWh0VQmu8=" });
  });

  it("refuses a head that has a counter but no hash, or a hash but no counter", () => {
    expect(() => nextChainLink({ lastIcv: 3, lastInvoiceHash: null })).toThrow(/chain/);
    expect(() => nextChainLink({ lastIcv: 0, lastInvoiceHash: "abc" })).toThrow(/chain/);
  });
});
