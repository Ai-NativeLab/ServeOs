import type { ReconLayer } from "./schema";

/**
 * One break a layer found, before it is written as a `reconciliation_exceptions`
 * row. Money is integer minor units; `amountMinor` is signed (actual − expected).
 */
export type ExceptionDraft = {
  layer: ReconLayer;
  type: string;
  amountMinor: number;
  expectedMinor?: number | null;
  actualMinor?: number | null;
  orderId?: string | null;
  orderPaymentId?: string | null;
  refundId?: string | null;
  shiftId?: string | null;
  settlementLineId?: string | null;
  /** Human context. `key`, when present, disambiguates two breaks of one type on the same links. */
  detail: Record<string, unknown>;
};

/** Stable identity of a break across re-runs of the same day: layer, type and what it points at. */
export function exceptionFingerprint(e: ExceptionDraft): string {
  const key = typeof e.detail.key === "string" ? e.detail.key : "";
  return [e.layer, e.type, e.orderId ?? "", e.orderPaymentId ?? "", e.refundId ?? "", e.shiftId ?? "", e.settlementLineId ?? "", key].join("|");
}

/** minor-unit amounts keyed by a name, e.g. method → minor. */
export type MinorByKey = Record<string, number>;

export function addTo(map: MinorByKey, key: string, minor: number): void {
  map[key] = (map[key] ?? 0) + minor;
}
