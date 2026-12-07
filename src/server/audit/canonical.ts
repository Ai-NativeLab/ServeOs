import { createHash } from "node:crypto";

export const ZERO_HASH = "0".repeat(64);

export type AuditActorType = "user" | "system" | "device" | "customer";

export type CanonicalInput = {
  prevHash: string;
  seq: number;
  tenantId: string;
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  metadata: Record<string, unknown>;
  /** RFC3339, fixed millisecond precision — the DB clock captured inside the tx. */
  createdAt: string;
};

/**
 * Deterministic, JSON-round-trip-stable encoding. Runs the exact JSON pass
 * Postgres jsonb persistence runs (JSON.stringify drops undefined/function/
 * symbol-valued keys and applies toJSON, e.g. Date -> ISO string), THEN emits
 * with recursively-sorted keys. Because it normalizes the same way the DB does,
 * the string the WRITER hashes from an in-memory object equals the string the
 * VERIFIER hashes after the row round-trips through the jsonb column, for ANY
 * input — otherwise the verifier would "detect" tamper that is only encoding drift.
 */
function stableStringify(value: unknown): string {
  return sortedEncode(JSON.parse(JSON.stringify(value ?? null)));
}

/** Encode an already JSON-normalized value (no undefined/Date/function) with sorted keys. */
function sortedEncode(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(sortedEncode).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedEncode(obj[k])}`).join(",")}}`;
}

/**
 * CANONICAL FORM v1 — FROZEN. The exact byte sequence that gets hashed for a
 * row with `hash_version = 1`: the nine fields the original spec names, with
 * the metadata object key-sorted. Nulls are explicit tokens so "no actor"
 * hashes differently from "actor missing from the encoding".
 *
 * Never change this function. Every row written before v2 was hashed with it,
 * and `verifyChain` recomputes those rows with it forever; a single byte of
 * drift reports every legacy chain as broken. Its output is pinned in
 * canonical.test.ts.
 */
export function canonicalize(input: CanonicalInput): string {
  return stableStringify({
    prevHash: input.prevHash,
    seq: input.seq,
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    metadata: input.metadata,
    createdAt: input.createdAt,
  });
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** The v1 hash. See `canonicalize`. */
export function entryHash(input: CanonicalInput): string {
  return sha256Hex(canonicalize(input));
}

/**
 * CANONICAL FORM v2 (#170).
 *
 * v1 covered nine of the row's fifteen columns. The other six were `id` and
 * `entry_hash`, which are legitimately outside, and four that are not:
 *
 *  - `summary`     — the sentence a person reads on /dashboard/audit;
 *  - `branch_id`   — where the action is attributed, which decides whose
 *                    refunds and drawer counts it is;
 *  - `actor_type`  — `actor_user_id` was hashed, so identity was protected, but
 *                    a user's action could be relabelled as the system's;
 *  - `fingerprint` — where it came from.
 *
 * Any of them could be rewritten and `verifyChain` still answered "intact".
 * v2 hashes all four, and its own version number.
 *
 * FINGERPRINT: HASHED, not advisory. It is evidence of origin (device, IP,
 * user agent) and is read as such; leaving it editable would leave "where did
 * this come from" forgeable in a log presented as tamper-evident. The argument
 * for keeping it out is that it holds personal data someone may one day have to
 * redact — but the append-only trigger already forbids rewriting it in place,
 * so excluding it from the hash would buy no redaction path today. If one is
 * ever needed it must arrive as a v3 form (for instance hashing a stored digest
 * of the fingerprint), not as an edit to this one.
 *
 * WHY A VERSION AND NOT A RE-HASH. Existing rows keep `hash_version = 1` and
 * keep verifying under v1; nothing is rewritten. Re-hashing history would mean
 * UPDATE-ing every audit row — which the append-only trigger exists to prevent
 * and would have to be disabled for — and a chain rebuilt wholesale is
 * indistinguishable from a chain forged wholesale: the old hashes, the only
 * evidence of what the rows said when they were written, would be gone. The
 * cost is stated plainly: the four columns of rows written BEFORE the cut-over
 * remain uncovered, exactly as they always were. Every row from the cut-over on
 * is covered.
 *
 * `v` is inside the hash and `verifyChain` refuses a version it does not know,
 * so a covered row cannot be passed off as a legacy one to shed its coverage:
 * its `entry_hash` was computed over these bytes and cannot equal the v1 hash.
 *
 * Like v1, this is FROZEN once shipped and pinned in canonical.test.ts. A
 * further change is a v3 beside it, never an edit.
 */
export const CURRENT_HASH_VERSION = 2;

export type CanonicalInputV2 = CanonicalInput & {
  summary: string;
  branchId: string | null;
  /** As STORED — the resolved value, not the optional one a caller passed. */
  actorType: AuditActorType;
  fingerprint: Record<string, unknown>;
};

/** Every string in an already JSON-normalized value — keys included — made well-formed. */
function wellFormedJson(value: unknown): unknown {
  if (typeof value === "string") return value.toWellFormed();
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(wellFormedJson);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k.toWellFormed(), wellFormedJson(v)]),
  );
}

/**
 * The v2 fields as they can actually be STORED: free text and every string
 * inside the two JSON columns made well-formed Unicode (`toWellFormed()`).
 *
 * Postgres cannot hold an unpaired UTF-16 surrogate. In a `text` column the
 * driver's UTF-8 encoding turns one into U+FFFD without a word; in `jsonb` its
 * escape is refused and the insert fails. Text reaches the log from clients
 * (a note cut mid-emoji, a pasted name), so hashing the raw string gave a row
 * whose stored bytes were not the hashed ones — and a chain reported broken
 * for good by a row nobody tampered with. v2 is therefore DEFINED over this
 * form: `canonicalizeV2` applies it, and `recordAuditEvent` stores exactly what
 * it returns, so what is hashed is what is stored. On a row read back from the
 * database it changes nothing (stored text is always well-formed), which is why
 * the verifier needs no special case.
 *
 * The JSON columns also go through the JSON pass here (see `stableStringify`),
 * so the object returned is the one the column will hold.
 *
 * v1 is untouched: it hashes the text it is given, as it always did.
 */
export function wellFormedV2(input: CanonicalInputV2): CanonicalInputV2 {
  return {
    ...input,
    action: input.action.toWellFormed(),
    entityType: input.entityType.toWellFormed(),
    entityId: input.entityId.toWellFormed(),
    summary: input.summary.toWellFormed(),
    metadata: wellFormedJson(JSON.parse(JSON.stringify(input.metadata ?? {}))) as Record<string, unknown>,
    fingerprint: wellFormedJson(JSON.parse(JSON.stringify(input.fingerprint ?? {}))) as Record<string, unknown>,
  };
}

export function canonicalizeV2(raw: CanonicalInputV2): string {
  const input = wellFormedV2(raw);
  return stableStringify({
    v: 2,
    prevHash: input.prevHash,
    seq: input.seq,
    tenantId: input.tenantId,
    branchId: input.branchId,
    actorUserId: input.actorUserId,
    actorType: input.actorType,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    summary: input.summary,
    metadata: input.metadata,
    fingerprint: input.fingerprint,
    createdAt: input.createdAt,
  });
}

export function entryHashV2(input: CanonicalInputV2): string {
  return sha256Hex(canonicalizeV2(input));
}

/**
 * The hash a row must carry under the canonical form it says it was written
 * with, or `null` for a version this code does not know — which the verifier
 * treats as a break, never as "skip".
 */
export function hashForVersion(version: number, row: CanonicalInputV2): string | null {
  if (version === 1) {
    return entryHash({
      prevHash: row.prevHash, seq: row.seq, tenantId: row.tenantId, actorUserId: row.actorUserId,
      action: row.action, entityType: row.entityType, entityId: row.entityId,
      metadata: row.metadata, createdAt: row.createdAt,
    });
  }
  if (version === 2) return entryHashV2(row);
  return null;
}
