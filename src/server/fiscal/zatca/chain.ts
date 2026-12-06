import { createHash } from "node:crypto";

/**
 * The previous-invoice hash of the FIRST document in a sequence: base64 of the
 * hex string of SHA-256("0"). Every official sample ZATCA publishes is a first
 * document and carries exactly this value (`chain.test.ts`).
 */
export const GENESIS_PREVIOUS_INVOICE_HASH = Buffer
  .from(createHash("sha256").update("0").digest("hex"), "utf8")
  .toString("base64");

/** The stored head of one EGS unit's document sequence. */
export type ChainHead = {
  /** Counter of the last document GENERATED in this sequence; 0 before the first. */
  lastIcv: number;
  /** Its base64 invoice hash; null before the first. */
  lastInvoiceHash: string | null;
};

export type ChainLink = { icv: number; previousInvoiceHash: string };

/**
 * The counter and previous-invoice hash the next document must carry.
 *
 * The chain follows GENERATION order and includes rejected documents: "the
 * ZATCA's platform will be storing and tracking the hash of rejected documents
 * as well", and a counter value "should not be re-used" (Technical Guidelines
 * §7). So the head advances when a document is signed, never when it is
 * accepted, and nothing ever moves it backwards.
 *
 * Pure: the caller holds the lock on the unit row that makes read-then-advance
 * atomic (see `./finalize`).
 */
export function nextChainLink(head: ChainHead): ChainLink {
  if (!Number.isSafeInteger(head.lastIcv) || head.lastIcv < 0) {
    throw new Error(`zatca chain: invalid counter ${head.lastIcv}`);
  }
  if ((head.lastIcv === 0) !== (head.lastInvoiceHash === null)) {
    throw new Error(
      `zatca chain: inconsistent head (counter ${head.lastIcv}, hash ${head.lastInvoiceHash === null ? "absent" : "present"}) — ` +
        "a sequence has a previous hash exactly when it has issued a document",
    );
  }
  return { icv: head.lastIcv + 1, previousInvoiceHash: head.lastInvoiceHash ?? GENESIS_PREVIOUS_INVOICE_HASH };
}
