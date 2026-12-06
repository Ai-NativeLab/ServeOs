/**
 * ZATCA's two non-document failure families. Together with
 * `FiscalDocumentError` (`../errors`) they are the three-way taxonomy the
 * `FiscalProvider` contract defines, with the same meanings ETA's pair has:
 *
 *   FiscalDocumentError   PERMANENT — this sale cannot become a valid document.
 *   ZatcaConfigError      PERMANENT — the document is fine, the setup is not
 *                         (no active EGS unit, an undecryptable key, ZATCA
 *                         refusing the credentials). Owner-actionable.
 *   ZatcaTransportError   RETRYABLE — the call did not land. Same bytes, later.
 *
 * Kept separate from `EtaConfigError` / `EtaTransportError` rather than
 * subclassing them: the ETA worker discriminates with `instanceof` on those
 * classes, and a ZATCA failure must never be mistaken for an ETA one.
 */
export class ZatcaConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ZatcaConfigError";
  }
}

export class ZatcaTransportError extends Error {
  readonly code = "zatca-transport";
  /** The HTTP status ZATCA answered with, when it answered at all. */
  readonly status?: number;
  /** A `Retry-After` the worker must treat as a floor on its backoff. */
  readonly retryAfterSeconds?: number;
  constructor(message: string, detail: { status?: number; retryAfterSeconds?: number } = {}) {
    super(message);
    this.name = "ZatcaTransportError";
    this.status = detail.status;
    this.retryAfterSeconds = detail.retryAfterSeconds;
  }
}
