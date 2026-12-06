import { describe, it, expect } from "vitest";
import {
  canonicalize, canonicalizeV2, sha256Hex, entryHash, entryHashV2, hashForVersion,
  CURRENT_HASH_VERSION, ZERO_HASH, type CanonicalInput, type CanonicalInputV2,
} from "./canonical";

const base: CanonicalInput = {
  prevHash: ZERO_HASH,
  seq: 1,
  tenantId: "11111111-1111-1111-1111-111111111111",
  actorUserId: null,
  action: "order.placed",
  entityType: "order",
  entityId: "order-1",
  metadata: { total: "125.40", channel: "pos" },
  createdAt: "2026-07-24T10:00:00.000Z",
};

describe("canonicalize", () => {
  it("is stable regardless of metadata key order", () => {
    const a = canonicalize({ ...base, metadata: { total: "125.40", channel: "pos" } });
    const b = canonicalize({ ...base, metadata: { channel: "pos", total: "125.40" } });
    expect(a).toBe(b);
  });

  it("encodes a null actor explicitly (not as absent)", () => {
    expect(canonicalize(base)).toContain('"actorUserId":null');
  });

  it("changes when any hashed field changes", () => {
    expect(canonicalize(base)).not.toBe(canonicalize({ ...base, seq: 2 }));
    expect(canonicalize(base)).not.toBe(canonicalize({ ...base, entityId: "order-2" }));
    expect(canonicalize(base)).not.toBe(canonicalize({ ...base, action: "order.cancelled" }));
  });

  it("drops undefined-valued metadata keys, matching JSON.stringify/jsonb round-trip", () => {
    expect(canonicalize({ ...base, metadata: { a: 1, note: undefined } }))
      .toBe(canonicalize({ ...base, metadata: { a: 1 } }));
  });

  it("hashes different Date values in metadata differently (honors toJSON like jsonb does)", () => {
    expect(canonicalize({ ...base, metadata: { at: new Date("2026-01-01T00:00:00.000Z") } }))
      .not.toBe(canonicalize({ ...base, metadata: { at: new Date("2020-01-01T00:00:00.000Z") } }));
  });

  it("is invariant across a JSON round-trip of the metadata (writer vs verifier agree)", () => {
    const meta = { at: new Date("2026-01-01T00:00:00.000Z"), note: undefined, n: 2, s: "x" };
    const roundTripped = JSON.parse(JSON.stringify(meta));
    expect(canonicalize({ ...base, metadata: meta }))
      .toBe(canonicalize({ ...base, metadata: roundTripped }));
  });

  it("changes when prevHash or metadata content changes (not just key order)", () => {
    expect(canonicalize(base)).not.toBe(canonicalize({ ...base, prevHash: "1".repeat(64) }));
    expect(canonicalize(base)).not.toBe(canonicalize({ ...base, metadata: { total: "999.99", channel: "pos" } }));
  });

  it("drops function/symbol-valued metadata keys, matching the jsonb round-trip", () => {
    const meta = { keep: 1, fn: () => 42, sym: Symbol("x") } as unknown as Record<string, unknown>;
    expect(canonicalize({ ...base, metadata: meta }))
      .toBe(canonicalize({ ...base, metadata: JSON.parse(JSON.stringify(meta)) }));
  });
});

describe("sha256Hex", () => {
  it("matches a known vector", () => {
    // echo -n "serveos" | shasum -a 256
    expect(sha256Hex("serveos")).toBe("010c67077dee8b2f60b3704c2075023e496f34a9ac2ae2a29f1aefd952670ff7");
  });

  it("is 64 lowercase hex chars", () => {
    expect(entryHash(base)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("ZERO_HASH", () => {
  it("is 64 zeros (genesis prevHash)", () => {
    expect(ZERO_HASH).toBe("0000000000000000000000000000000000000000000000000000000000000000");
  });
});

/**
 * #170 — canonical form v2. v1 (everything above) hashed nine of the row's
 * fifteen columns, so `summary`, `branch_id`, `actor_type` and `fingerprint`
 * could be rewritten without the chain noticing. v1 is frozen exactly as it
 * was: rows written under it keep verifying under it.
 */
const baseV2: CanonicalInputV2 = {
  ...base,
  summary: "Order #12 placed",
  branchId: "22222222-2222-2222-2222-222222222222",
  actorType: "customer",
  fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: "10.0.0.7", userAgent: "pos/1.4" },
};

describe("canonical form v2 (#170)", () => {
  it("leaves v1 byte-for-byte as it was, so existing rows keep their hashes", () => {
    expect(canonicalize(base)).toBe(
      '{"action":"order.placed","actorUserId":null,"createdAt":"2026-07-24T10:00:00.000Z","entityId":"order-1",'
      + '"entityType":"order","metadata":{"channel":"pos","total":"125.40"},'
      + '"prevHash":"0000000000000000000000000000000000000000000000000000000000000000","seq":1,'
      + '"tenantId":"11111111-1111-1111-1111-111111111111"}',
    );
    expect(entryHash(base)).toBe(sha256Hex(canonicalize(base)));
  });

  it("is pinned: the exact bytes v2 hashes", () => {
    expect(canonicalizeV2(baseV2)).toBe(
      '{"action":"order.placed","actorType":"customer","actorUserId":null,'
      + '"branchId":"22222222-2222-2222-2222-222222222222","createdAt":"2026-07-24T10:00:00.000Z",'
      + '"entityId":"order-1","entityType":"order",'
      + '"fingerprint":{"appVersion":null,"deviceId":null,"deviceTokenHash":null,"ip":"10.0.0.7","userAgent":"pos/1.4"},'
      + '"metadata":{"channel":"pos","total":"125.40"},'
      + '"prevHash":"0000000000000000000000000000000000000000000000000000000000000000","seq":1,'
      + '"summary":"Order #12 placed","tenantId":"11111111-1111-1111-1111-111111111111","v":2}',
    );
  });

  it.each([
    ["summary", { summary: "Order #12 placed [edited]" }],
    ["branchId", { branchId: "33333333-3333-3333-3333-333333333333" }],
    ["branchId → null", { branchId: null }],
    ["actorType", { actorType: "system" as const }],
    ["fingerprint", { fingerprint: { ...baseV2.fingerprint, ip: "10.0.0.8" } }],
    // …and the nine it inherits.
    ["action", { action: "order.cancelled" }],
    ["entityType", { entityType: "sale" }],
    ["entityId", { entityId: "order-2" }],
    ["metadata", { metadata: { total: "1.00", channel: "pos" } }],
    ["actorUserId", { actorUserId: "44444444-4444-4444-4444-444444444444" }],
    ["createdAt", { createdAt: "2026-07-24T10:00:00.001Z" }],
    ["seq", { seq: 2 }],
    ["prevHash", { prevHash: "1".repeat(64) }],
    ["tenantId", { tenantId: "55555555-5555-5555-5555-555555555555" }],
  ])("changes when %s changes", (_field, change) => {
    expect(entryHashV2({ ...baseV2, ...change })).not.toBe(entryHashV2(baseV2));
  });

  it("commits to its own version, so a v2 hash can never equal the v1 hash of the same event", () => {
    expect(canonicalizeV2(baseV2)).toContain('"v":2');
    expect(entryHashV2(baseV2)).not.toBe(entryHash(baseV2));
  });

  it("is stable across fingerprint key order and the jsonb round-trip, like metadata", () => {
    const reordered = { userAgent: "pos/1.4", ip: "10.0.0.7", appVersion: null, deviceTokenHash: null, deviceId: null };
    expect(entryHashV2({ ...baseV2, fingerprint: reordered })).toBe(entryHashV2(baseV2));
    expect(entryHashV2({ ...baseV2, fingerprint: { ...baseV2.fingerprint, extra: undefined } })).toBe(entryHashV2(baseV2));
  });

  it("hashForVersion picks the rule by the row's version and knows no others", () => {
    expect(hashForVersion(1, baseV2)).toBe(entryHash(base));
    expect(hashForVersion(2, baseV2)).toBe(entryHashV2(baseV2));
    expect(hashForVersion(3, baseV2)).toBeNull();
    expect(hashForVersion(0, baseV2)).toBeNull();
    expect(CURRENT_HASH_VERSION).toBe(2);
  });
});

/**
 * #170 review — the form is defined over WELL-FORMED text. An unpaired
 * surrogate cannot be stored (Postgres keeps U+FFFD in its place), so v2
 * hashes what will be stored; v1 is frozen and is left exactly as it was.
 */
describe("canonical form v2 hashes well-formed Unicode (#170)", () => {
  const LONE = "\ud83d";

  it("hashes an unpaired surrogate as the U+FFFD that is stored in its place", () => {
    expect(entryHashV2({ ...baseV2, summary: `cut ${LONE}` })).toBe(entryHashV2({ ...baseV2, summary: "cut \ufffd" }));
    expect(entryHashV2({ ...baseV2, action: `a${LONE}`, entityType: `t${LONE}`, entityId: `i${LONE}` }))
      .toBe(entryHashV2({ ...baseV2, action: "a\ufffd", entityType: "t\ufffd", entityId: "i\ufffd" }));
  });

  it("does so inside metadata and fingerprint, keys included", () => {
    expect(entryHashV2({ ...baseV2, metadata: { [`k${LONE}`]: [`v${LONE}`] }, fingerprint: { ua: `x${LONE}` } }))
      .toBe(entryHashV2({ ...baseV2, metadata: { "k\ufffd": ["v\ufffd"] }, fingerprint: { ua: "x\ufffd" } }));
  });

  it("leaves well-formed text alone, paired surrogates (emoji) included", () => {
    expect(canonicalizeV2({ ...baseV2, summary: "ok 😀 مرحبا" })).toContain('"summary":"ok 😀 مرحبا"');
  });

  it("does not touch v1: a legacy row is recomputed from the raw stored text", () => {
    expect(canonicalize({ ...base, action: `a${LONE}` })).not.toBe(canonicalize({ ...base, action: "a\ufffd" }));
  });
});

