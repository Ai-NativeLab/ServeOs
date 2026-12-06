# ZATCA Fiscal Provider — Implementation Plan

> **Status, 2026-12-06 (after review round 1):** Stages 0–6 are implemented;
> 8 partly; 7 and 9 not started. The authoritative status table, with what is
> and is not verified, is the design spec's §16. Stage text below is the
> original plan and is kept as written.

**Spec:** [`docs/moai/specs/2026-12-06-zatca-fiscal-provider-design.md`](../specs/2026-12-06-zatca-fiscal-provider-design.md)
**Issue:** #221 · **Branch:** `feat/221-zatca-fiscal-provider`

Each stage is independently testable and leaves `npx tsc --noEmit`,
`npx eslint <touched>` and `npm run test` green. Stages 1–4 need no ZATCA
credentials. Test-first throughout: the official sample values (spec §2) are
the first failing tests.

Conventions: logic under `src/server/fiscal/zatca/`; tenant data through
`withTenant()`; every mutating service emits an audit event or is listed with
a reason in `src/server/audit/coverage.ts`; money through
`src/lib/order-totals.ts` and `src/server/fiscal/decimal.ts`; ETA behaviour
unchanged.

---

## Stage 0 — Spec, plan, primary sources *(this commit)*

- `docs/moai/specs/…-zatca-fiscal-provider-design.md`, this plan.
- `docs/references/zatca/`: Security Features standard (pdf + txt), the six
  OpenAPI documents, the embedded sample documents and CSR; README updated.

**Done when:** committed before any code.

## Stage 1 — Pure library *(no DB, no network)*

`src/server/fiscal/zatca/`, each with a `*.test.ts` written first:

| Step | File | Proves |
|---|---|---|
| 1.1 | `xml.ts` — strict reader (elements, attributes, namespaces, text, CDATA, comments, char/predefined entity refs; rejects DTD) and C14N 1.1 writer | canonical form of hand cases; rejects DTD/entities |
| 1.2 | `hash.ts` — `invoiceHash(xml)`: remove 3 elements, canonicalise, SHA-256, base64 | **equals `ds:DigestValue` in all 5 official samples** |
| 1.3 | `qr.ts` — TLV encode/decode, 255-byte and 700-char guards | **decodes the 5 official QRs; re-encoding reproduces them byte-for-byte** |
| 1.4 | `sign.ts` — certificate facts (issuer string, decimal serial, SPKI, CA signature), certificate digest, signed-properties block + digest, ECDSA sign/verify | **cert digest ×5, signed-properties digest ×5, signature verifies on the official simplified sample**; sign/verify round trip with the test key |
| 1.5 | `chain.ts` — genesis PIH, `nextLink(head)` | **genesis equals the samples' PIH**; counter monotonic |
| 1.6 | `ubl.ts` — `buildInvoiceXml(input)` (hashable body, canonical) and `assembleSignedInvoice(...)` for simplified/standard invoice, credit note, debit note | element paths and order equal the official simplified sample; round trip: re-parse → same hash → signature verifies → QR matches XML |
| 1.7 | `test-support/test-signer.ts` — throwaway secp256k1 key + self-signed cert | — |

**Done when:** all official-vector tests pass; no new dependency.

## Stage 2 — Schema and migration

- `src/server/fiscal/zatca/schema.ts`: `zatca_tenant_config`,
  `zatca_egs_units`, `zatca_submissions` + enums (spec §9.2); export from
  `src/db/schema.ts`.
- `npm run db:generate`; hand-append the ENABLE/FORCE RLS + isolation policy
  blocks (pattern: `drizzle/0046_*.sql`); `npm run db:migrate:test`;
  `npm run db:check:test`.
- `zatca/rls.test.ts`: cross-tenant read/write isolation for all three;
  constraint tests (parent XOR, unique ICV per unit, unique uuid).
- `demo/reset` and any "all tenant tables" inventories updated if they
  enumerate tables.

**Done when:** `db:check:test` clean, RLS tests green, whole suite green.

## Stage 3 — Order mapping, provider, transport

- `zatca/map-order.ts`: `Order`/`OrderItem`/`Refund` → `FiscalDocument`
  (lines, VAT split, exclusive and inclusive pricing, service-charge line),
  with the refusals in spec §4.4–4.5 as `FiscalDocumentError` subclasses.
- `zatca/errors.ts`: `ZatcaConfigError`, `ZatcaTransportError`.
- `zatca/transport.ts`: `ZatcaTransport` interface (`reportInvoice`,
  `clearInvoice`; onboarding calls declared for Stage 5), `HttpZatcaTransport`
  (fetch, Basic auth, `Accept-Version: V2`, `Clearance-Status`), status →
  outcome mapping per [API]. **Never exercised against ZATCA here.**
- `zatca/provider.ts`: `ZatcaFiscalProvider implements
  FiscalProvider<ZatcaConfig>`; `provider.ts` gains the type parameter;
  `index.ts` routes SA → ZATCA, adds `resolveEtaFiscalProvider`.
- Tests: mapper arithmetic (both pricing modes, discount, service charge,
  refusals); provider against a fake transport for 200/202/208/303/400/401/
  409/5xx; `provider.test.ts` selection cases (EG, SA, other).

**Done when:** provider tests green; ETA tests untouched and green.

## Stage 4 — Enqueue, finalize, worker, hooks

- `zatca/config.ts`: `resolveZatcaConfig` (unit resolution order, secret
  thunks), `zatca/secrets.ts` (AES-256-GCM envelope with tenant/unit/column
  AAD).
- `zatca/zatca-enqueue.ts`: `isZatcaEnabled`, `enqueueZatcaDocument`,
  `enqueueCorrectedZatcaDocument`.
- `zatca/zatca-finalize.ts`: `finalizeZatcaSubmission` (unit row lock → ICV/PIH →
  build → sign → QR → store → advance head), `enqueueAndFinalizeSimplifiedInvoice`,
  `reconcileMissingZatcaInvoices`.
- `zatca/zatca-worker.ts`: `drainZatcaSubmissions` (claim with lease, submit,
  settle, backoff, 20 h alert); `src/app/api/fiscal/worker/route.ts` calls it.
- Hooks: `record-sale.ts` (SA branch after commit), `refund.ts` (SA branch in
  the refund transaction).
- Audit: `zatca.submission.{reported,cleared,rejected,failed}` events;
  `coverage.ts` entries.
- Tests: Saudi sale → queued + finalized row with ICV 1 and genesis PIH;
  second sale chains; N concurrent finalizations → no duplicate ICV;
  refund → credit note referencing the invoice number; worker with fake
  transport for each verdict; rejected → corrected row with new UUID/ICV;
  non-SA tenants unaffected; ETA suite unchanged.

**Done when:** a Saudi sale and a refund each produce a queued ZATCA document
in tests; full suite green.

## Stage 5 — Onboarding *(needs the owner for anything real)*

- `zatca/csr.ts` (asn1js): CSR equal in structure to [SAMPLE csr]; test
  decodes ours and the sample and compares field by field.
- Config service: tenant config CRUD (zod: VAT number, address rules),
  EGS-unit lifecycle (`createUnit`, `requestComplianceCsid(otp)`,
  `runComplianceChecks`, `requestProductionCsid`, `renew`, `retire`), each
  audited, behind `fiscal:manage`.
- Transport onboarding calls + fake-transport tests.
- **Owner:** portal account, OTP, test VAT entity; first sandbox run.

## Stage 6 — Tenant-facing surfaces

- Dashboard `/dashboard/fiscal` for SA: registration, units, submissions,
  corrected-document action. Read the Next.js 16 guides under
  `node_modules/next/dist/docs/` first (AGENTS.md).
- POS receipt + `/api/pos/v1/sales/[id]/fiscal` + storefront `/order/[token]`:
  Arabic simplified-tax-invoice block and QR.
- POS: pre-sale warning without an active unit; offline refusal for SA (spec §8).
- Nav gating for SA; masking tests for token/POS surfaces.

## Stage 7 — B2B: standard invoices and clearance *(Q2)*

- Saudi buyer capture (VAT number, national address), `standard_*` kinds in
  the worker (clearance, `303` fallback, cleared XML → QR), "not issued until
  cleared" in the till/dashboard; units renewed with `1100`.

## Stage 8 — Saudi readiness and launch gates

- R5 delivery-fee VAT (own spec; touches `src/lib/order-totals.ts`).
- VAT categories `Z`/`E`/`O` with `VATEX-SA-*` reasons.
- Credit note on post-payment order cancellation (Q7).
- Archive store + residency (Q1); PDF/A-3 if confirmed required.
- KMS-backed KEK; certificate-expiry monitoring; platform-admin fleet view.
- SDK validator in CI once the owner obtains the SDK.
- Sandbox → simulation → production certification runs.

## Stage 9 — Offline issuance *(Q3, only if confirmed)*

- Device-side key, CSR relay, local chain, `sale.recorded.fiscal` payload,
  server-side verification on sync (spec §8).

---

## Verification commands (every code commit)

```bash
npx tsc --noEmit
npx eslint <touched paths>
npm run test
# when a migration is added:
npm run db:migrate:test && npm run db:check:test
```
