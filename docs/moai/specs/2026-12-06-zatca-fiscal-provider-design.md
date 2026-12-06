# ServeOS — ZATCA (Saudi "Fatoora" Phase 2) Fiscal Provider Design

**Date:** 2026-12-06 · **Issue:** #221 · **Branch:** `feat/221-zatca-fiscal-provider`
**PRD:** [`docs/prds/prd-high-zatca-einvoicing.md`](../../prds/prd-high-zatca-einvoicing.md) (PRD-003, deadline 2027-02-01)
**Plan:** [`docs/moai/plans/2026-12-06-zatca-fiscal-provider.md`](../plans/2026-12-06-zatca-fiscal-provider.md)
**Status:** Design complete; plan Stages 1–4 implemented (see §16). Not legal or tax advice.

## 0. How to read this document

The ETA work found that specs written from memory were wrong in many details
(`docs/ailab/specs/2026-08-30-eta-verified-findings-addendum.md`). So every rule
here carries a source tag, and anything without a primary source is marked
**UNVERIFIED** and collected in §14.

| Tag | Source | Where |
|---|---|---|
| **[TG §n]** | E-invoicing Detailed Technical Guidelines, v2 (Nov 2022) | `docs/references/zatca/tech-guidelines.txt` |
| **[XML §n / BR-…]** | XML Implementation Standard v1.2 (19 May 2023) | `docs/references/zatca/xml-standard.txt` |
| **[SEC §n]** | Security Features Implementation Standards v1.2 (19 May 2023) | `docs/references/zatca/security-features.{pdf,txt}` — **added by this work** |
| **[DD]** | Electronic Invoice Data Dictionary (19 May 2023) | `docs/references/zatca/data-dictionary.tsv` |
| **[API name]** | Developer-portal OpenAPI documents, "e-Invoicing Sandbox Release (2.1.0)" | `docs/references/zatca/api/*.json` — **added by this work**, fetched 2026-12-06 |
| **[SAMPLE name]** | Signed documents and the CSR embedded as examples inside [API] | `docs/references/zatca/api-samples/` — **added by this work** |

Two classes of evidence are stronger than prose and are used wherever they exist:

- **Reproduced** — a value in an official sample that our code recomputes
  byte-for-byte (a hash, a digest, a signature that verifies). These are tests.
- **Observed** — a structure read off an official sample (element order, a TLV
  layout) that we copy but cannot independently check.

**The official SDK could not be obtained.** ZATCA's SDK download link
(`sadzit.sharepoint.com`, linked from zatca.gov.sa and from the developer
portal's `env-config.js`) now redirects to a Microsoft login. Nothing was
logged into. Consequences: (a) no SDK sample invoices were used — the only
official samples are the five documents embedded in [API]; (b) **no document
ServeOS generates has been run through any ZATCA validator** (SDK `fatoora
-validate`, the web validator, or the sandbox). Everything in Stage 2 is
verified against the samples and the written rules only. See §14 U1.

Where a written standard and an official sample disagree, **the sample wins**
and the disagreement is recorded (§14).

---

## 1. Decisions on the PRD's open questions (Q1–Q10)

The PRD says these are "meant to stay open" for a team session. The owner has
since asked for decided defaults rather than menus, so each is decided here and
labelled. None of them is irreversible in the code written so far.

| # | Question | Default (owner to confirm) | Reason |
|---|---|---|---|
| **Q1** | Where does Saudi tenant data live? | **default, owner to confirm:** build and sandbox on the existing Postgres; **no production Saudi tenant is activated until residency is settled**. Design assumption: the signed XML (and cleared XML) is additionally written to a KSA-resident object store at acceptance, keyed by tenant/UUID, as the six-year archive. **Implemented as a gate, not as an archive:** nothing is submitted to the production environment until the deployment sets `ZATCA_ARCHIVE_TARGET` (`zatca/config.ts` `assertArchiveConfigured`; the config service also refuses to select production without it). Documents wait, recoverably. The archive store itself is not built. | The retention/residency rule is in the Regulation/Resolution, which is **not retrieved** (§14 U10) — it cannot be designed against precisely yet, but it must not be possible to go live by accident without it. |
| **Q2** | B2B (standard) invoices in v1? | **default, owner to confirm:** **no B2B trigger for Saudi in v1.** Units onboard with functionality map `0100` (simplified only). The library builds and signs standard documents and the provider can call clearance (tested against a fake), but nothing in the POS/dashboard creates one. | ServeOS is retail/hospitality; simplified is the 24-hour, non-blocking flow that maps onto the existing queue. Clearance blocks issuance and needs a buyer-capture form with a Saudi address — a stage of its own (§12 Stage 7). `0100` keeps compliance checks at 3 documents instead of 6 [TG §3.3.4.2]. Moving to `1100` later is a CSID renewal, not a re-model. |
| **Q3** | Does Saudi need offline selling? | **default, owner to confirm:** **launch online-only.** The server signs (deployment scenarios [TG §3.5.1]/[TG §3.5.4]); a Saudi till that is offline cannot complete a sale. Offline issuance is designed (§8) as a later stage that moves the key to the till ([TG §3.5.2]). | [TG §3.5.4] requires the stamp and QR to be applied *before the invoice is presented to the customer*; with the key on the server that is impossible offline. Device-side signing is a large, security-sensitive addition (key on every till). The data model already supports it (a unit per device), so the decision is reversible. |
| **Q4** | What is a document sequence? | **default, owner to confirm:** **one EGS unit per tenant at launch** (the "central" unit), with the schema keyed by `egs_unit_id` so branch- or device-scoped units can be added without migration. Resolution order for a document: device's unit → branch's unit → tenant default unit. | Fewest certificates = one OTP round-trip for a non-technical owner (the PRD's highest-risk journey). Contention is one row lock per document for a few milliseconds of local hashing/signing — negligible at ServeOS tenant sizes. [TG §3.5.1]: "one CSID per taxpayer, and one per unique sequence". |
| **Q5** | Which entity holds the VAT registration? | **default, owner to confirm:** **the tenant.** One VAT number per tenant; a business with two VAT registrations is two tenants. VAT groups are out of scope for v1. | `tenants` is already the billing and legal boundary; the CSR's Organization Identifier is one VAT number per certificate [SEC §2.2.2 Table 1]. |
| **Q6** | ETA or ZATCA first? | **Decided by events:** ETA shipped first and owns `FiscalProvider`. ZATCA conforms to it; the one shared change is making the config type a parameter (§10). | Fact, not a choice — `src/server/fiscal` exists. |
| **Q7** | Do current voids violate the prohibited-functions rule? | **default, owner to confirm:** `line_void`/`order_void` are treated as **pre-issuance** edits and left alone; **every post-payment reversal for a Saudi tenant must go through `issueRefund` → credit note.** Follow-up required: an order moved to `cancelled` after its invoice was issued must also raise a credit note (not built — §13). | `line_void`/`order_void` are `pos_adjustment_events` types on a ticket (`src/server/pos/tender-schema.ts`); the ZATCA document is created only after `recordSale` commits. **This is a reading of the schema, not the full audit the PRD asks for** — and the rule itself is unverified (§14 U10). |
| **Q8** | Free or paid? | **default, owner to confirm:** **free on every plan**, no entitlement gate. | PRD recommendation; gating a legal obligation makes the Basic plan unsellable in Saudi. No `entitlements` check is added anywhere in this work. |
| **Q9** | Who is the Saudi tax adviser? | **default, owner to confirm:** none is appointed; **engaging one is a launch prerequisite**, and §14 is the agenda to hand them. | Cannot be decided in code. |
| **D11** *(added in review)* | How is VAT applied to a **delivery fee**? ServeOS charges it outside its VAT base. | **default, owner and tax adviser to confirm:** a **standard-rated (15 %) line whose VAT is inside the fee**, so the customer-facing total does not change. A tenant setting, `zatca_tenant_config.delivery_fee_vat` = `standard_inclusive` (default) or `not_decided`; only an explicit `not_decided` holds delivery orders back (they wait, and are invoiced automatically once decided). | A Saudi invoice must state a VAT treatment for every charge, and refusing every delivery order is not a launchable default. Inclusive keeps prices customers already saw. Consequence the adviser must see: the invoice states more VAT than `orders.vat_amount` records (the fee's embedded VAT), so ServeOS's own VAT analytics under-report by that amount until `order-totals` is taught the same rule (§11 R5). |
| **Q10** | Solution-provider registration needed? | **default, owner to confirm:** **no** — rely on technical conformity; do not register. | PRD Appendix D cites ZATCA's own overview page for this. Not re-verified here (§14 U20). |

---

## 2. What is verified, concretely

Reproduced against the five [SAMPLE] documents (all are tests in
`src/server/fiscal/zatca/*.test.ts`):

| Fact | Evidence |
|---|---|
| **Invoice hash** = base64(SHA-256(C14N 1.1 of the invoice with `ext:UBLExtensions`, `cac:Signature` and the `QR` `cac:AdditionalDocumentReference` removed)) | Recomputed equal to `ds:DigestValue` in all 5 samples, and to the `invoiceHash` in the [API reporting] and [API clearance] request bodies. Rule text: [TG §5.2 Step 1], [SEC §2.3.3 1.3.1], [XML BR-KSA-26]. |
| **Certificate digest** = base64( hex( SHA-256( the base64 text of the certificate ) ) ) | Recomputed in all 5. Note it hashes the *base64 string*, not the DER bytes, and base64-encodes the *hex string*. [TG §5.2 Step 3] says only "hash the certificate… encode… using base64". |
| **Signed-properties digest** = base64( hex( SHA-256( text of `xades:SignedProperties` as laid out in the document, with `xmlns:xades` declared on it and `xmlns:ds` declared on each `ds:` child ) ) ) | Recomputed in all 5. **Whitespace-sensitive** and not a canonical form: [TG §5.2 Step 5] says "linearize… and remove the spaces", which does **not** reproduce the samples. We emit the samples' exact layout (§14 U3). |
| **Signature value** = ECDSA-with-SHA-256 (DER) computed over the **raw 32-byte invoice hash** | Verifies with the embedded certificate's key on [SAMPLE reporting]. **One sample only**: the four standard-invoice samples do not verify under this or any other rule tried (§14 U2). [TG §5.2 Step 2]: "Sign the generated invoice hash… (not encoded)". |
| **Key** = EC `secp256k1` | Curve read from the certificates in all 5 samples and from [SAMPLE csr]; [TG §5.2] openssl commands. ([SEC §2.2.2] says "P-256" in its illustrative profile — samples win.) |
| **Genesis PIH** = base64 of the hex string of SHA-256("0") = `NWZlY2ViNjZm…ZTdlOQ==` | Equal in all 5 samples. |
| **QR TLV** layout, tags 1–9 | Decoded from all 5 (§6). |

Observed (copied, not independently checkable): UBL element order, the
`ext:UBLExtensions` skeleton, attribute sets (`schemeID`, `unitCode`,
`mimeCode`), the CSR subject/extension layout.

---

## 3. Scope of this design

**In:** EGS onboarding (CSR, compliance CSID, compliance checks, production
CSID, renewal); simplified invoices (reported ≤ 24 h) and standard invoices
(cleared before issue); credit and debit notes; UBL 2.1 structure; ICV and PIH
chain; canonicalisation and hash; signature and XAdES properties; QR; offline
POS; key storage; failure/retry/resubmission; what Saudi tenants see; Saudi
readiness items; mapping onto `src/server/fiscal`.

**Out:** VAT return filing, VAT groups, self-billing, prepayment invoices
(`386`), PDF/A-3 rendering (design note only, §9.4), other GCC regimes.

---

## 4. Documents

### 4.1 Types and flows

| ServeOS event | ZATCA document | Type code / `@name` | Flow | Existing `eta_doc_type` analogue |
|---|---|---|---|---|
| Sale (POS, web, WhatsApp), no business buyer | Simplified tax invoice | `388` / `0200000` | **Reporting**, ≤ 24 h | `e_receipt` |
| Refund of a simplified invoice | Simplified credit note | `381` / `0200000` | Reporting | `return_receipt` |
| Sale to a VAT-registered buyer *(deferred, Q2)* | Standard tax invoice | `388` / `0100000` | **Clearance**, before issue | `e_invoice` |
| Refund of a standard invoice *(deferred)* | Standard credit note | `381` / `0100000` | Clearance | `credit_note` |
| Under-charge correction *(no ServeOS trigger; needed for compliance checks)* | Debit note | `383` | as its invoice | — |

Sources: type codes and the `@name` subtype [XML §11.2.1]; "tax invoices
should follow the clearance model whereas the simplified tax invoices should
follow the reporting model" [TG §4.2]; 24 hours [TG §4.3.1], [API reporting]
warning `BR-KSA-98`; credit/debit notes need a billing reference [XML
BR-KSA-56] and a reason [XML BR-KSA-17].

`@name` is 7 characters: positions 1–2 subtype (`01`/`02`), 3–7 flags
(third-party, nominal, export, summary, self-billed) — all `0` for ServeOS
[XML §11.2.1].

### 4.2 Asymmetry between the two flows

- **Reporting** [API reporting]: ZATCA does not stamp; the document must
  already carry our stamp and QR. `200` = `REPORTED`, `202` = reported with
  warnings, `400` = `NOT_REPORTED` with `errorMessages`, `409` = "already
  Reported successfully earlier", `401`, `406` (bad `Accept-Version`), `500`.
- **Clearance** [API clearance]: `200` = `CLEARED` with `clearedInvoice`
  (base64 XML, ZATCA-stamped, QR applied), `202` = cleared with warnings,
  `208` = "Invoice Hash Previously Submitted" (returns the cleared invoice
  again), `303` = clearance switched off → use reporting, `400`, `401`, `500`.
  **The returned XML is the legal document**; ours is discarded for
  presentation purposes.

### 4.3 UBL 2.1 structure (simplified invoice)

Element order below is the order in [SAMPLE reporting]; UBL's XSD is
order-sensitive, so the builder emits exactly this order. Mandatory status is
from [DD] column 18 (simplified) / 15 (standard).

```
Invoice (xmlns, xmlns:cac, xmlns:cbc, xmlns:ext)
├─ ext:UBLExtensions                       cryptographic stamp (KSA-15) — excluded from hash
├─ cbc:ProfileID                           "reporting:1.0" (both flows — [SAMPLE clearance-request] too)
├─ cbc:ID                                  invoice number (BT-1)
├─ cbc:UUID                                (KSA-1) [XML BR-KSA-03]
├─ cbc:IssueDate / cbc:IssueTime           the moment the document is SIGNED (not the order's placed_at), KSA local, hh:mm:ss [XML BR-KSA-70/04]
├─ cbc:InvoiceTypeCode @name               §4.1
├─ cbc:Note @languageID                    optional
├─ cbc:DocumentCurrencyCode / TaxCurrencyCode   "SAR"
├─ cac:BillingReference/cac:InvoiceDocumentReference/cbc:ID    credit/debit notes only [XML BR-KSA-56]
├─ cac:AdditionalDocumentReference  ID=ICV  cbc:UUID = counter, digits only [XML BR-KSA-33/34]
├─ cac:AdditionalDocumentReference  ID=PIH  Attachment/EmbeddedDocumentBinaryObject @mimeCode=text/plain [XML BR-KSA-61/26]
├─ cac:AdditionalDocumentReference  ID=QR   Attachment/EmbeddedDocumentBinaryObject — excluded from hash
├─ cac:Signature                           cbc:ID + cbc:SignatureMethod constants — excluded from hash
├─ cac:AccountingSupplierParty/cac:Party
│   ├─ cac:PartyIdentification/cbc:ID @schemeID   other seller ID, e.g. CRN [XML BR-KSA-08]
│   ├─ cac:PostalAddress                   StreetName, BuildingNumber (4 digits [XML BR-KSA-37]),
│   │                                      CitySubdivisionName (district), CityName, PostalZone (5 digits [XML BR-KSA-66]),
│   │                                      Country/IdentificationCode — all mandatory [XML BR-KSA-09]
│   ├─ cac:PartyTaxScheme                  CompanyID = VAT number (15 digits, starts and ends with 3 [XML BR-KSA-40]), TaxScheme/ID=VAT
│   └─ cac:PartyLegalEntity/cbc:RegistrationName
├─ cac:AccountingCustomerParty/cac:Party   may be empty on a simplified invoice; full block on a standard one
├─ cac:Delivery/cbc:ActualDeliveryDate     standard invoices [XML BR-KSA-15]
├─ cac:PaymentMeans                        PaymentMeansCode (UNTDID 4461); + cbc:InstructionNote = reason, on notes [XML BR-KSA-17]
├─ cac:AllowanceCharge                     document-level discount (ChargeIndicator=false) with its TaxCategory
├─ cac:TaxTotal                            TaxAmount only (tax-currency total)
├─ cac:TaxTotal                            TaxAmount + one TaxSubtotal per (category, rate)
├─ cac:LegalMonetaryTotal                  LineExtensionAmount, TaxExclusiveAmount, TaxInclusiveAmount,
│                                          AllowanceTotalAmount, PrepaidAmount, PayableAmount
└─ cac:InvoiceLine × n                     ID, InvoicedQuantity @unitCode, LineExtensionAmount,
                                           TaxTotal(TaxAmount, RoundingAmount = line incl. VAT [XML BR-KSA-51]),
                                           Item(Name, ClassifiedTaxCategory(ID, Percent, TaxScheme/ID)),
                                           Price/PriceAmount
```

A credit note is an `Invoice` root with type code `381` — not a UBL
`CreditNote` document — and its amounts are **positive**; the type code carries
the sign. Confirmed by [SAMPLE clearance-response-202], which is a credit note:
the builder reproduces its hashed bytes (indentation aside), `BillingReference`,
`InstructionNote` and `Delivery` included.

**Issue date and time are the instant the document is signed** — one value read
once, used for `IssueDate`/`IssueTime`, QR tag 3, `xades:SigningTime`,
`zatca_submissions.issued_at`, and as the start of the 24-hour reporting window.
A web order paid 30 hours after it was placed gets an invoice dated when it is
paid and issued, not backdated to the placement.

### 4.4 Money and rounding

Rules [XML §9, §10, BR-CO-*]: **half-up on decimals**, two decimals ("half-way
values always round up"), round only final results; `TaxAmount` (BT-110) is the
sum of the category tax amounts; each category tax amount = taxable amount ×
rate / 100 rounded to two decimals (BR-CO-17); `TaxExclusiveAmount` = Σ line
net − allowances + charges; `TaxInclusiveAmount` = exclusive + tax;
`PayableAmount` = inclusive − prepaid + rounding amount (BR-CO-16; BT-114,
`cbc:PayableRoundingAmount`, optional on every document type [DD]).

**What the customer paid is never changed** — `orders.total` /
`refunds.total_amount` is the document's `PayableAmount`, always. The mapper
(`zatca/map-order.ts`) derives the split ZATCA requires of it, in exact decimal
arithmetic (`src/server/fiscal/decimal.ts`, no floats):

1. line nets — the stored amount for a VAT-exclusive charge; for VAT-inclusive
   charges, `gross × 100 / (100 + rate)` half-up, computed once for their sum and
   shared out by largest remainder;
2. category VAT = `Σ nets × rate / 100` half-up — **BR-CO-17 holds exactly, with
   no tolerance**; line VAT amounts are that figure shared out;
3. `PayableRoundingAmount` = payable − (Σ nets + VAT).

Why step 3 exists: a VAT-**inclusive** price cannot always be split into a net
and a tax that both round exactly. 0.50 including 15 % is 0.43 net, and 15 % of
0.43 is 0.06 — 0.49; no two-decimal net fixes that (about one inclusive total
in eight is like this). The halala is *stated* as the rounding amount. It is
never folded into a tax figure that would break BR-CO-17 (the first version of
this mapper tolerated a 0.01 BR-CO-17 miss; that tolerance is gone). A rounding
amount is at most 0.01 by construction; anything larger means the stored
figures do not describe the sale and the document is refused
(`ZatcaIrreconcilableError`, permanent). `map-order.test.ts` checks BR-CO-17 and
the bound for every inclusive total from 0.01 to 30.00.

For a VAT-**exclusive** sale the rounding amount is zero, because
`src/lib/order-totals.ts` now rounds the same product the same way. It did not
before: it rounded a binary float (`Math.round(x * 100) / 100`), and 1.50 × 15 %
is 0.225 exactly but 0.22499999999999998 as a double, giving 0.22 instead of
0.23. That module is shared by every tenant and the POS, so the fix is proven
narrow there: `order-totals.test.ts` compares the new arithmetic with the old
over every amount from 0.00 to 3,000.00 at 5 %, 14 % and 15 % (on top and
included) and requires them to differ **only on exact half-cent ties, and only
upward by one cent**.

Consequence to know: where a rounding amount is used, the document's VAT may
differ by one halala from `orders.vat_amount` (which is not altered).

- **Order discount** → spread over the lines (each line's net is what was
  charged for it), not a document-level allowance.
- **Service charge** → its own invoice line, category `S`.
- **Delivery fee** → its own line, category `S`, **VAT-inclusive whatever the
  order's own pricing** — decision D11 (§1). `not_decided` makes such orders
  wait (`ZatcaDeliveryFeeUndecidedError`), recoverably.

### 4.5 VAT categories

`S` 15 % only in v1. `Z`/`E`/`O` need a `VATEX-SA-*` reason code and Arabic
reason text per line [XML §11.2.4, BR-KSA-18]; `product_tax_codes` is ETA
vocabulary (GS1/EGS item codes) and is **not** reused. A later stage adds a
`zatca_product_tax_categories` table; until then every line is `S` at the
order's `vat_rate_snapshot`, and a Saudi order whose snapshot rate is 0
(VAT disabled) is refused (`ZatcaVatDisabledError`) because a zero-rated or
exempt line without a reason code is a rejection.

---

## 5. Counter, chain, hash, signature

### 5.1 Invoice counter (ICV) and previous-invoice hash (PIH)

- One counter and one chain **per EGS unit** (document sequence) [TG §3.5.1],
  [XML BR-KSA-33/34/61].
- ICV starts at 1, increments by 1, digits only, **never reused** — a rejected
  document keeps its ICV and the correction takes a new one [TG §7 FAQ
  "counter value should not be re-used"].
- PIH of the first document = the genesis constant (§2). PIH of every later
  document = the **invoice hash (base64) of the previously generated document
  in the sequence, including rejected ones** [TG §7 FAQ: "Document 3 should
  have its Previous Invoice Hash as the hash of Document 2 even though it was
  rejected"]. The base64 form for non-genesis links follows [XML BR-KSA-26]
  ("base64 encoded SHA256"); no official multi-document sample exercises it
  (§14 U7).
- Submission order is free: "it can be uploaded in any order so long as they
  are generated in a sequence… Sequence will be validated only in backend…
  Any gaps identified… may result in penalties" [TG §7 FAQ]. So **the chain is
  advanced at signing time, and every signed document must eventually be
  submitted** — an abandoned signed document is a gap.

**Allocation** (`zatca/zatca-finalize.ts`): inside the tenant transaction, `SELECT …
FOR UPDATE` the `zatca_egs_units` row (it always exists once onboarded, so a
row lock suffices — unlike ETA's first-receipt case that needed an advisory
lock), read `last_icv`/`last_invoice_hash`, build → hash → sign, write the
new chain head and then the submission row in the same transaction (head
first, so a failure of the last write is a rollback of both — tested). Two concurrent
sales on one unit serialise on the row lock; a rollback releases both the
counter and the head together, so there is no gap and no reuse. Lock order,
fixed everywhere in the ZATCA code: submission row → unit row → tenant
advisory lock (the last taken by `recordAuditEvent` for the
`zatca.document.issued` event). No ZATCA code path takes them in another
order, and the refund transaction — which holds the tenant advisory lock when
it queues a credit note — only *inserts* a new submission row and never waits
on an existing one.

### 5.2 Hash

`zatca/c14n.ts` + `zatca/hash.ts`. Steps [TG §5.2 Step 1], [SEC §2.3.3]:
remove the three elements, canonicalise (C14N 1.1,
`http://www.w3.org/2006/12/xml-c14n11`), SHA-256, base64.

**Dependency decision: none added.** Canonicalisation is ~200 lines for the
document class involved (no DTD, no `xml:*` attributes — the only place C14N
1.1 differs from 1.0). A small strict XML reader + canonical writer is written
in-repo and **proven against all five official digests**. `xml-crypto` +
`@xmldom/xmldom` were considered and rejected: they would enter the
signing path of a legal document as two new runtime dependencies to do
something the samples let us verify directly, and `xml-crypto` implements
C14N 1.0 and exclusive C14N, not 1.1. The reader rejects DTDs and entity
declarations outright (no XXE surface).

For documents ServeOS *generates*, the builder emits the hashed body already
in canonical form and inserts the three excluded elements with no surrounding
whitespace, so "remove and canonicalise" returns exactly the bytes that were
hashed. A test re-parses every generated document and re-derives the hash
through the same reader that reproduces the official samples.

### 5.3 Signature and XAdES

`zatca/sign.ts`, Node `crypto` only. Structure [SEC §2.3.3]; values §2.

1. `invoiceHash` (32 bytes).
2. `SignatureValue` = base64(DER ECDSA-SHA256 over those 32 bytes).
3. `xades:SignedProperties`: `SigningTime` (the EGS clock [SEC §2.2.1 #13]),
   certificate digest, `X509IssuerName`, `X509SerialNumber` (decimal).
4. Signed-properties digest over the exact text block (§2, §14 U3).
5. `ds:SignedInfo` with two `ds:Reference`s (invoice, signed properties),
   `ds:KeyInfo/ds:X509Certificate`.

`X509IssuerName` formatting is copied from the samples
(`CN=…, DC=…, DC=…, DC=…` — most-specific first, comma-space separated). Node's
`X509Certificate.issuer` prints the same RDNs newline-separated in the
opposite order; `sign.ts` converts, and the test asserts the samples' string.

Known departures of ZATCA's profile from textbook XAdES — recorded so nobody
"fixes" them: the signature is over the invoice hash rather than over
canonical `SignedInfo`; the second reference's `Type` is
`http://www.w3.org/2000/09/xmldsig#SignatureProperties` in the samples, where
[SEC §2.3.3] says `http://uri.etsi.org/01903#SignedProperties`; the element is
`xades:SigningCertificate`, where [SEC] says `SigningCertificateV2`; there is
no `SignaturePolicyIdentifier` or `SignedDataObjectProperties` in the samples.
Samples win.

Standard invoices: "the seller *may* optionally include a stamp" [TG §4.3.2];
[SAMPLE clearance-request] is signed. ServeOS signs them too (one code path).

---

## 6. QR code

Base64 of concatenated TLV, ≤ 700 base64 characters [SEC §4.1], [TG §6].
Tag 1 byte, length 1 byte, value bytes. Encodings as **observed in all five
samples** (they differ from [SEC §4] for tags 6–7 — §14 U8):

| Tag | Content | Value bytes |
|---|---|---|
| 1 | Seller name | UTF-8 of `RegistrationName` |
| 2 | Seller VAT number | UTF-8, 15 digits |
| 3 | Timestamp | UTF-8 `IssueDate` + `T` + `IssueTime` (no zone suffix in samples) |
| 4 | Total with VAT | UTF-8 of `TaxInclusiveAmount` as written in the XML |
| 5 | VAT total | UTF-8 of `TaxAmount` as written |
| 6 | Invoice hash | UTF-8 of the **base64 string** (44 bytes), not the raw 32 bytes |
| 7 | ECDSA signature | UTF-8 of the **base64 string** of the DER signature |
| 8 | Public key | **raw DER** `SubjectPublicKeyInfo` (88 bytes for secp256k1) |
| 9 | CA's signature of the stamp certificate | **raw DER** signature bytes from the X.509 certificate — **simplified documents only** |

Length is one byte, so a value over 255 bytes is unencodable: the seller name
is the only free-length field. `qr.ts` throws on overflow and on a result over
700 characters; the config service validates the name length up front
(Arabic is 2 bytes per letter — a 111-byte bilingual name plus the rest came to
632 characters in [SAMPLE reporting], so the practical ceiling is roughly 150
bytes of seller name).

For a cleared standard invoice the QR is taken from the XML ZATCA returns
[TG §4.3.2].

The printed QR image is rendered from the base64 string with the `qrcode`
package already used for ETA receipts.

---

## 7. EGS onboarding and the certificate lifecycle

### 7.1 Sequence

Sources: [TG §3.2–3.3], [API compliance-csid], [API compliance-invoice],
[API onboarding], [API renewal].

1. **Owner** enters VAT number, legal name (Arabic required), CRN, national
   address, and creates an EGS unit (name, branch, industry).
2. **Owner** gets an OTP from the Fatoora portal (valid 1 hour [TG §3.3.2])
   and pastes it. *Cannot be automated; needs the owner's portal login.*
3. **Server** generates a secp256k1 key pair and a PKCS#10 CSR (§7.2), stores
   the encrypted private key (§9), `status = csr_generated`.
4. `POST /compliance` — headers `OTP`, `Accept-Version: V2`; body `{csr}`
   (base64 of the PEM). Response `{requestID, dispositionMessage: "ISSUED",
   binarySecurityToken, secret}`. Store → `compliance_csid`.
5. **Compliance checks** — `POST /compliance/invoices`, Basic auth
   (`binarySecurityToken` : `secret`), body `{invoiceHash, uuid, invoice}`.
   For map `0100`: simplified invoice, simplified debit note, simplified
   credit note; `1000`: the three standard ones; `1100`: all six
   [TG §3.3.4.2]. The server generates these itself from a fixed synthetic
   sale, signed with the unit's key and the compliance certificate, on the
   unit's real ICV chain (they consume ICVs 1–3). → `compliance_passed` or
   `compliance_failed` with ZATCA's messages shown to the owner.
6. `POST /production/csids` — Basic auth with the compliance CSID; body
   `{compliance_request_id}`. Response as step 4. Store → `active`, record
   `not_after` from the certificate.
7. **Renewal** — `PATCH /production/csids`, headers `OTP`, `Accept-Version`,
   Basic auth with the *current production* CSID, body `{csr}` (a new key
   pair). `428` = `NOT_COMPLIANT` returns a compliance certificate and the
   checks must be re-run. The unit keeps its ICV/PIH chain across renewal.
8. **Revocation** is a portal action by the taxpayer [TG §3.3.7]; there is no
   API for it in [API]. ServeOS offers "retire unit" (stops signing) and tells
   the owner to revoke on the portal. Automatic revocation on VAT
   deregistration [TG §3.3.8] surfaces as `401` on submit → unit `suspended`,
   documents stay queued, owner alerted.

Base URL: `https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal` is
the only one in a primary source [API `servers`]. The simulation and
production base paths are **UNVERIFIED** (§14 U4) and are configuration
(`ZATCA_API_BASE_<ENV>`), with production refusing to start without one.

Environments are strictly separate; a unit's `environment` is fixed at
creation and a certificate is never used against another base URL.

### 7.2 CSR

Layout copied from [SAMPLE csr] (decoded with `openssl req -text`):

- Subject: `C=SA`, `OU=<branch or TIN for groups>`, `O=<taxpayer name>`,
  `CN=<unit name / asset tag>`.
- Extension `1.3.6.1.4.1.311.20.2` (certificate template name) =
  `ZATCA-Code-Signing` in the sample. The per-environment values widely quoted
  elsewhere (`TSTZATCA-…`, `PREZATCA-…`) are **UNVERIFIED** (§14 U5) and are
  therefore a per-environment config value, defaulting to the sample's.
- `subjectAltName` → `directoryName` with `SN` = EGS serial
  `1-<provider>|2-<model>|3-<serial>`, `UID` = VAT number, `title` =
  functionality map (`0100`), `registeredAddress` = location,
  `businessCategory` = industry. Field meanings [SEC §2.2.2 Table 1].
- Signed ECDSA-SHA256 with the unit's key.

Built with `asn1js` (already a dependency for the ETA e-seal) and signed with
Node `crypto`; `pkijs` cannot do it because WebCrypto has no secp256k1.
EGS serial for ServeOS: `1-ServeOS|2-<app version>|3-<unit uuid>`.

**Not built in Stage 2** (plan Stage 5). No ZATCA endpoint was called by this
work.

### 7.3 Unit status

`draft → csr_generated → compliance_csid → compliance_passed → active →
(expiring) → active | suspended | retired`, plus `compliance_failed` (retry).
Only `active` units sign production documents.

---

## 8. Offline POS

Today (Q3 default): the Electron POS records `sale.recorded` events in its
offline log and replays them through `src/server/pos/sync-ingest.ts` →
`recordSale`. For a Saudi tenant under server-side signing, a sale synced
later would be signed *after* the customer left with an unstamped receipt —
non-compliant with [TG §3.5.4]. So:

**Launch behaviour.** The catalog/config payload the till already fetches
(`/api/pos/v1/catalog`) gains `fiscal: { regime: "zatca", offlineIssuance:
false }`. When the till is offline and `offlineIssuance` is false it refuses to
complete a sale ("Saudi tax invoices need a connection"). Server-side,
`sync-ingest` still accepts a late `sale.recorded` for a Saudi tenant (the
money was taken; refusing it loses the sale), issues the invoice with the
**sale's** `occurredAt` as issue date/time, flags the row `issued_offline`,
and alerts the owner. That is a non-compliance the system makes visible
rather than hides.

**Later stage — device-side signing ([TG §3.5.2]).**
- Each till is its own EGS unit: `zatca_egs_units.pos_device_id` set,
  `signing_location = 'device'`. Onboarding stays in the dashboard; the server
  generates nothing — the **till** generates the key pair in the OS keystore
  (Electron `safeStorage`), produces the CSR, and the server only relays CSR ↔
  CSID. The private key never reaches the server.
- The till holds the certificate, its ICV and its PIH in its local store and
  advances them atomically with the sale event. It builds, hashes, signs and
  prints the QR offline using the same pure library (`zatca/` has no server
  imports for exactly this reason).
- `sale.recorded` gains `fiscal: { uuid, icv, pih, invoiceHash, signedXml }`.
  `sync-ingest` verifies (hash recomputes; signature verifies against the
  unit's certificate; ICV = stored head + 1; PIH = stored head hash), stores
  the row as already-finalized, and the worker reports it. A verification
  failure is stored as `failed` with the device's document preserved — the
  server never re-signs a document a customer already holds.
- 24-hour clock runs from the sale. The till shows "N invoices unsent, oldest
  Xh" and the owner is alerted at 20 h. CRLs are valid 7 days, "which would
  allow EGSs to work fully offline for seven days" [SEC §2.2.1 #14] — a
  ceiling on the certificate check, not on reporting.
- Device loss = key compromise → owner revokes on the portal [TG §3.3.7];
  the unit is `retired` and its unsent documents are still reported by the
  server (reporting authenticates with the CSID + secret, which the server
  keeps a copy of).

---

## 9. Storage, keys, archive

### 9.1 How ETA stores credentials — and why ZATCA cannot copy it exactly

ETA columns hold **references** (`env://ETA_<TENANT_SLUG>__<NAME>`), resolved
from `process.env` at use, tenant-namespaced, never the value
(`src/server/fiscal/config.ts`). That works because ETA secrets are typed in
by a human and deployed.

ZATCA's private key is **generated at runtime** during onboarding, and the
CSID secret arrives in an API response; neither can be put into the
deployment environment by a request handler. So the *principle* is kept and
the *mechanism* changes:

- Columns still hold an opaque reference, never plaintext:
  `private_key_ref`, `compliance_secret_ref`, `production_secret_ref`.
- A reference is `enc:v1:<keyId>:<iv>:<tag>:<ciphertext>` — AES-256-GCM
  envelope, key from `process.env.ZATCA_KEK_<keyId>` (32 bytes, base64),
  **AAD = `<tenantId>|<egsUnitId>|<column>`** so a ciphertext copied to
  another tenant's or unit's row fails to decrypt (the same cross-tenant
  guarantee ETA's namespace check gives).
- An `env://ZATCA_<SLUG>__<NAME>` reference form (ETA's, for a key provisioned
  out-of-band or held in an HSM) is a compatible later addition — the column
  already holds an opaque reference — but is **not implemented**; only sealed
  envelopes are read today.
- Decryption is a thunk resolved only at signing/submit time, exactly as
  `EtaConfig.erp.clientSecret` is; nothing is logged; `redactedErrorSummary`
  is reused for error text; the read models and the POS/token surfaces never
  select these columns (extend `config-service.test.ts`'s masking walk).
- Certificates (`binarySecurityToken`) are public and stored in clear.
- **default, owner to confirm:** env-held KEK for launch; move to a managed
  KMS (wrap/unwrap) before the first production tenant. [SEC §2.2.1 #6/#8]
  asks for non-exportable keys in a "hardware or software based security
  module" and "reasonable techniques… such as disk encryption"; an env KEK is
  the weakest reading of that.

### 9.2 Tables (new, RLS on all three)

`zatca_tenant_config` — one per Saudi tenant: `vat_number`,
`seller_name_ar`, `seller_name_en`, `seller_id_scheme` (`CRN` default),
`seller_id`, `address_json` (street, additional street, building number,
district, city, postal code, country — Arabic and optional English),
`environment` (`sandbox|simulation|production`), `activation_status`
(`not_configured|pending|active|suspended`), `default_egs_unit_id`,
`activated_at` (the reconciliation sweep only invoices sales placed after it —
a sale rung before onboarding is never retroactively invoiced).

`zatca_egs_units` — one per document sequence: `name`, `branch_id?`,
`pos_device_id?`, `egs_serial`, `invoice_types` (`0100`), `signing_location`
(`server|device`), `status` (§7.3), `csr_pem`, `private_key_ref`,
`compliance_request_id`, `compliance_certificate`, `compliance_secret_ref`,
`production_certificate`, `production_secret_ref`, `certificate_not_after`,
**`last_icv` (bigint, default 0)**, **`last_invoice_hash` (text, null =
genesis)**, timestamps.

`zatca_submissions` — one per document: `egs_unit_id`, `kind`
(`simplified_invoice|simplified_credit_note|standard_invoice|standard_credit_note` — debit notes are built by the library for the compliance checks but have no ServeOS trigger, so they are not a storable kind),
`order_id` xor `refund_id` (RESTRICT, same CHECK idea as ETA),
`status` (`pending|reported|cleared|rejected|failed` — a transport failure is not a status: the row stays `pending` with a later `next_attempt_at`), `has_warnings`,
`invoice_number`, `uuid`, `icv`, `previous_invoice_hash`, `invoice_hash`,
`signed_xml` (text), `qr_payload`, `cleared_xml`, `supersedes_id` (the
rejected row a correction replaces), `buyer_json`, `response_json`,
`attempts`, `next_attempt_at`, `last_error`, `issued_at`, `submitted_at`,
`accepted_at`, `late_notified_at`, `created_at`. Unique: `(tenant, uuid)`,
`(egs_unit, icv)`, one original per `(tenant, kind, order)` /
`(tenant, kind, refund)` where `supersedes_id is null`, and one *live*
(non-rejected) row per the same keys.

Added in review round 1 (migration `0057`): `zatca_submissions.problem_code`
(why a `pending` row is waiting or a `failed` row needs a person),
`deferrals`, a foreign key on `supersedes_id`; `zatca_tenant_config.delivery_fee_vat`
(D11); `zatca_egs_units.location` / `industry` / `compliance_report_json`; and
`zatca_owner_alerts` — one row per (tenant, cause, Saudi day), the ledger that
makes owner alerts once-per-cause-per-day. RLS on the new table.

`signed_xml` is `text`, not `json`/`jsonb`: it is the exact byte sequence
that was hashed and signed (the ETA `json`-vs-`jsonb` lesson, one step
further).

### 9.3 Why new tables rather than generalising `eta_*`

The PRD suggested renaming `eta_tenant_config`/`eta_submissions` to
`fiscal_*`. Not done, deliberately: `eta_submissions` is shaped by ETA's
model (self-computed uuid, submission-uuid polling, `json` wire column,
`eta_doc_type`), its partial indexes are what the ETA worker's idempotency
rests on, and "do not change ETA behaviour" is a hard rule of this work. ZATCA
needs columns ETA has no use for (ICV, PIH, signed XML, cleared XML, unit).
Two narrow tables behind one provider interface is the lower-risk shape now;
a `fiscal_*` unification is a mechanical follow-up once both are live and is
listed in §10.

### 9.4 Archive

Retention period, format (PDF/A-3 with embedded XML) and residency are in
documents not retrieved (§14 U10). Design assumption: `signed_xml` /
`cleared_xml` are never updated or deleted (FKs RESTRICT; no service deletes
them; demo-reset is the only deleter and is non-production), and a later
stage copies each accepted document to the KSA archive store (Q1). PDF/A-3
rendering is not designed here.

---

## 10. Mapping onto `src/server/fiscal`

| Piece | Existing | ZATCA |
|---|---|---|
| Provider contract | `FiscalProvider` (`provider.ts`) | **Reused.** `ZatcaFiscalProvider implements FiscalProvider<ZatcaConfig>` |
| Provider selection | `resolveFiscalProvider` (`index.ts`): EG → ETA, else no-op | **Changed:** SA → ZATCA. The ETA worker calls a new `resolveEtaFiscalProvider` that keeps the old EG/no-op behaviour exactly |
| Neutral document | `FiscalDocument`, `FiscalDocLine`, `FiscalTaxAmount` | **Reused** as the money split handed to the UBL writer. ETA-only line fields are filled with stated placeholders (below) |
| Inputs | `FiscalSaleInput`, `FiscalRefundInput`, `FiscalInvoiceInput` | **Reused** for the money split (`taxCodes: []`; the ETA chain fields `previousUuid`/`deviceSerial` are passed empty — ZATCA's counter and previous hash are supplied at stamping time by `zatca-finalize`, under the unit lock). `buildInvoice` throws: B2B is deferred |
| Finalized document | `FinalizedFiscalDocument {docType, wire, uuid, qrUrl}` | **Reused:** `wire = {xml, invoiceHash, icv, pih, invoiceNumber}`, `uuid` = UBL UUID, `qrUrl` = QR base64 (a payload, not a URL — field name is ETA's) |
| Submit result | `FiscalSubmitResult` | **Reused:** `accepted`/`rejected`; `responseJson` carries ZATCA's body incl. `clearedInvoice` |
| `poll` / `lookupReceipt` | ETA async verdicts | `poll` throws (ZATCA answers synchronously); `lookupReceipt` omitted (optional) |
| Money helpers | `decimal.ts` | **Reused** unchanged |
| Errors | `FiscalDocumentError` (permanent, data), `EtaConfigError`, `EtaTransportError` | `FiscalDocumentError` **reused** as the base of ZATCA document errors; new `ZatcaConfigError` / `ZatcaTransportError` with the same three-family meaning |
| Effects | `recordFiscalAudit`, `notifyFiscalFailure` (`effects.ts`) | `notifyFiscalFailure` **reused**; audit uses `recordAuditEvent` with `entityType: "zatca_submission"` and `zatca.*` actions (ETA's helper hard-codes `eta_submission`) |
| Enqueue | `enqueueFiscalDocument`, `isFiscalEnabled` (EG-only) | **New** `zatca/zatca-enqueue.ts` (`isZatcaEnabled`, `enqueueZatcaDocument`, `enqueueCorrectedZatcaDocument`). `isFiscalEnabled` is **not** widened — several UI gates read it as "ETA active" |
| Finalize | `finalizeSubmissionRow`, `enqueueAndFinalizeReceipt`, `reconcileMissingReceipts` | **New** `zatca/zatca-finalize.ts` with the same three roles |
| Worker | `drainEtaSubmissions` | **New** `zatca/zatca-worker.ts` `drainZatcaSubmissions`; **route changed** to call both and return `{fiscal, zatca}` |

(The three files carry a `zatca-` prefix inside their own folder because the
audit coverage guardrail keys its allowlist on file basename; a second
`worker.ts` would have inherited the ETA worker's exemptions.)

| Piece | Existing | ZATCA |
|---|---|---|
| Sale hook | `recordSale` post-commit try/catch | **Changed:** adds the Saudi branch beside the Egyptian one |
| Refund hook | `issueRefund` in-transaction enqueue | **Changed:** adds the Saudi branch |
| Tables | `eta_*`, `product_tax_codes` | **New** `zatca_*` (§9.2); `eta_*` untouched |
| Dashboard / receipts | `src/app/dashboard/fiscal`, POS receipt, `/order/[token]` | **Later stage** (§11) |

Shared-code changes, all type-level or additive:

1. `FiscalProvider<TConfig = EtaConfig>` — the default keeps every existing
   reference compiling unchanged.
2. `resolveFiscalProvider` return type widens; `resolveEtaFiscalProvider`
   added and used by `worker.ts` (one import and one call; behaviour identical).
3. `src/app/api/fiscal/worker/route.ts` also drains ZATCA.
4. `record-sale.ts`, `refund.ts`: one extra branch each.
5. `src/server/audit/coverage.ts`: entries for the new services.

Known warts accepted for now (follow-ups, not blockers):

- `FiscalDocLine.codeSource` is typed `EtaCodeSource` and mandatory. ZATCA has
  no such concept; the ZATCA builder sets `"egs"` and never reads it.
  `itemCode`/`internalCode` carry the product id, `taxType` carries the ZATCA
  VAT category (`S`), `unitType` the UN/ECE unit code (`PCE`). Making these
  ETA-only fields optional touches ETA's wire mapper and is deferred.
- `FiscalDocument.docType` is `EtaDocType`; the mapping in §4.1 is used.
- `FiscalSubmitResult.etaUuid`/`etaLongId` are unused by ZATCA.
- Unifying `eta_*` + `zatca_*` into `fiscal_*` (§9.3).

---

## 11. What Saudi tenants see, and readiness items

### 11.1 Surfaces (later stage — not built in Stage 2)

- **POS receipt:** title "فاتورة ضريبية مبسطة / Simplified Tax Invoice";
  seller name (Arabic), VAT number, address; invoice number; date/time; lines
  with unit price, quantity, VAT; totals excl. VAT, VAT 15 %, incl. VAT; the
  QR. The existing fiscal block on the POS sale response
  (`/api/pos/v1/sales/[id]/fiscal`) gains the ZATCA QR payload. Receipt field
  list is from [DD] simplified-mandatory terms; the *printed* layout rules are
  in the Resolution (not retrieved, §14 U10).
- **Storefront order page (`/order/[token]`):** the same block and QR once the
  invoice is signed; status text "issued" — never ZATCA's internal messages
  (same masking stance as ETA's token surface).
- **Owner dashboard (`/dashboard/fiscal`):** for SA tenants the page shows
  Tax registration → EGS units (status, expiry, onboard/renew with OTP) →
  Submissions (kind, number, ICV, status, warnings, ZATCA's messages, age
  against 24 h, "issue corrected document" on rejected rows). Gated by
  `fiscal:manage`. Nav item shown for `country ∈ {EG, SA}`.
- **Cashier:** nothing new except a pre-sale warning when the tenant has no
  `active` unit.

### 11.2 Readiness items (PRD launch prerequisites)

| # | Item | State / design |
|---|---|---|
| R1 | Seller VAT number | `zatca_tenant_config.vat_number`; zod: 15 digits, first and last `3` [XML BR-KSA-40] |
| R2 | Seller structured address | `address_json`; building number 4 digits, postal code 5 digits [XML BR-KSA-37/66]; all six parts mandatory [XML BR-KSA-09]. Held on the tenant config (one registered address), not on `branches`, mirroring ETA's `wireContextJson` decision. Per-branch addresses = per-branch units later |
| R3 | Arabic content | Seller name and address in Arabic are config fields; line names use `order_items.name_ar` with `name_en` fallback; exemption-reason Arabic text is deferred with `Z`/`E`/`O` |
| R4 | 15 % VAT against existing settings | `defaultVatRate("SA")` is 15, so a Saudi tenant's tax settings start there. The tax settings page warns a Saudi tenant when VAT is off or the rate is not 15 %. The mapper refuses an order sold with no VAT. `pricesIncludeVat` both ways supported (§4.4) |
| R5 | **Delivery fee is outside ServeOS's VAT base** | **No longer a blocker:** issued as a VAT-inclusive standard-rated line by default (D11, §4.4). Still open: `computeOrderTotals` itself does not know the fee carries VAT, so `orders.vat_amount` and VAT analytics exclude it — a money-authority change needing its own spec once D11 is confirmed |
| R6 | SAR | Saudi tenants are created with `tenants.currency = SAR`; the builder writes `SAR` for both currency codes; `saveZatcaRegistration` refuses a tenant that does not price in SAR. Receipt and order page print the tenant's currency |
| R7 | Timezone | `IssueDate`/`IssueTime` are emitted in `Asia/Riyadh` (UTC+3, no DST) regardless of `tenants.timezone` [XML BR-KSA-70] |
| R8 | Invoice number | `<orderNumber>` for sales, `<orderNumber>-R<n>` for refunds (same scheme ETA uses); a correction of a rejected document appends `-C<n>`. Uniqueness/format rule [XML BR-KSA-F-06] limits length only |

---

## 12. Failure, retry, resubmission

A signed document holds a counter and a link in its sequence, so "give up" is
almost never right. What happens is decided in one place
(`zatca/zatca-outcomes.ts`), by what can make the problem go away:

| Outcome | Row | Causes | Behaviour |
|---|---|---|---|
| **Retrying** | `pending`, `problem_code = zatca-transport` | network, timeout, `5xx`, `429` | same bytes again; backoff 30 s × 2ⁿ capped at 30 min; **never abandoned** |
| **Waiting** | `pending` + `problem_code` | the *setup*, not the document: unit suspended / not onboarded, ZATCA refusing the certificate (`401`/`403`), a server key or address missing, the production archive gate, an undecided tenant setting | looked at again every 30 min and **moves on by itself** once the cause is gone; woken at once when setup is repaired (`wakeWaitingZatcaSubmissions`); owner may re-queue. A lapsed certificate overnight costs nothing but time |
| **Failed** | `failed` + `problem_code` | this sale's own data cannot become a document: VAT off, figures that do not add up, a credit note whose invoice will never exist | no retry; owner fixes and re-queues (`requeueZatcaSubmission`). Only ever an **unsigned** row — the refusal happens before the sequence is touched — so no counter is stranded |
| **Rejected** | `rejected` | ZATCA `400` | terminal, never re-sent; counter and hash stay in the chain; the answer is a **new** document (`enqueueCorrectedZatcaDocument`: new UUID, new counter, PIH = current head) [TG §7] |

- `200`/`202` → `reported` / `cleared` (`has_warnings` on `202`).
- `409` (reporting) / `208` (clearance) → already with ZATCA: settled as
  accepted. This is what makes "timeout after send, then retry" safe.
- `303` on clearance → clearance is off: the same document goes to reporting.
- **A credit note waiting for its invoice** waits a *bounded* number of times
  (12, growing 1 min → 1 h, ≈ 7 h) and is then failed and surfaced; if the
  invoice is already `failed`, the note fails at once. It never waits forever.
- **The claim is ordered by how long a row has been due**, not by age, so a
  tenant's waiting rows queue up behind work that can proceed and can never fill
  the batch and starve its new documents.
- **Owner alerts are one per cause per Saudi calendar day** (`zatca_owner_alerts`),
  not one per document, in owner language (`zatca/alerts.ts`). Alerts and audit
  metadata carry the cause code — never raw error text, which can name
  deployment settings; that text stays in `last_error` for support.
- **The late-reporting warning** is raised at 20 h counted from `issued_at`.
- **At the till:** a failure while signing at sale time is recorded on the row
  immediately (same rules), so the receipt can say the tax invoice is pending or
  could not be issued (`getZatcaSaleInvoice`: `issued | pending | not_issued`,
  with no cause exposed to the customer).

Idempotency: enqueue is `ON CONFLICT DO NOTHING` on the original-document
index; finalization re-checks under the row lock; every worker write is
compare-and-set on the claim lease.

**Time budget.** The ZATCA drain has its own route (`/api/fiscal/zatca-worker`),
its own schedule (`.github/workflows/zatca-worker.yml`, every 15 min; a daily
`vercel.json` safety net) and its own 240 s budget inside a 300 s function,
checked before every tenant, every row and every call to ZATCA; rows leased but
not reached are handed straight back. It no longer runs behind ETA's drain, and
the ETA route is byte-identical to `origin/main` again.

Sale path never blocks: enqueue + finalize run after `recordSale`'s
transaction commits, inside its existing try/catch. Refund path: the enqueue
is inside the refund transaction; signing is done by the worker.

## 13. What cannot be finished without the owner

1. **Fatoora portal account + OTP** — every real compliance/production CSID,
   and therefore every sandbox/simulation/production call, the compliance
   checks, and the first proof that a ServeOS document is accepted.
2. **A Saudi VAT-registered test entity** (VAT number, CRN, national address).
3. **ZATCA SDK access** — the download now needs a Microsoft sign-in (and has
   a terms-of-use acceptance). The owner must obtain it; wiring `fatoora
   -validate` into CI is the cheapest real validation available (PRD B.0).
4. **Confirmation of Q1–Q10** (§1), in particular Q1 residency, Q3 offline and
   R5 delivery-fee VAT.
5. **A Saudi tax adviser** (Q9) for §14 U10–U12, U14.
6. **KEK / KMS provisioning** (`ZATCA_KEK_*`) and the per-environment API base
   URLs.
7. **Terms-of-service wording** on liability (PRD §3), and acceptance of
   ZATCA's subscriber agreement [SEC §2.2.1 #3].

---

## 14. UNVERIFIED ledger

| # | Claim relied on or left open | Status |
|---|---|---|
| U1 | Generated XML is accepted by ZATCA | **Never validated** by SDK, web validator or sandbox. Highest-risk item |
| U2 | Signature rule (ECDSA-SHA256 over the raw invoice hash) | Reproduced on **one** official sample (simplified). The standard samples' signatures do not verify under any rule tried — they appear to be hand-edited examples (one carries a QR hash that differs from its own digest) |
| U3 | Signed-properties digest is whitespace-sensitive; our layout = the samples' | Reproduced for the samples' layout only. [TG §5.2 Step 5] describes a different procedure |
| U4 | Simulation and production API base URLs | Only the developer-portal (sandbox) URL is primary-sourced |
| U5 | CSR template names per environment | Only `ZATCA-Code-Signing` observed ([SAMPLE csr]) |
| U6 | ~~Credit/debit note = `Invoice` root with `381`/`383`, positive amounts, `BillingReference` placement~~ | **Closed** (review): [SAMPLE clearance-response-202] is a credit note; the builder reproduces it byte for byte (indentation aside). Debit notes share the path with type code `383` |
| U7 | Non-genesis PIH is the previous document's base64 hash | [XML BR-KSA-26] text; no multi-document sample |
| U8 | QR tags 6/7 carry base64 *strings*, tag 3 has no zone suffix | Observed in 5 samples; contradicts [SEC §4.1] ("32 bytes", example with `Z`) |
| U9 | `IssueTime` without `Z` means KSA local time | [XML BR-KSA-70] |
| U10 | Prohibited functions, 6-year retention, KSA residency, PDF/A-3, printed-receipt layout, penalties | In the Regulation and the Resolution — **not retrieved** |
| U11 | Whether a credit note may precede the reporting of its original; whether a customer must be re-issued a corrected simplified invoice | Not found in sources read |
| U12 | Whether a simplified invoice may be issued to a VAT-registered buyer (and under what threshold) | Not found; drives Q2 |
| U13 | API rate limits, timeouts, payload size limits | Not in [API] |
| U14 | VAT treatment of delivery fees and service charges in KSA | Tax question; drives R5 |
| U15 | Renewal keeps the ICV/PIH chain; renewal window before expiry | [TG §3.2.2] read only at summary level |
| U16 | Certificate validity ("up to 60 months" [SEC §2.2.2]) and behaviour at expiry | Illustrative profile only |
| U17 | Compliance-check documents may consume the unit's real ICVs | Assumption |
| U18 | `cbc:ProfileID` is `reporting:1.0` for standard invoices too | Observed in [SAMPLE clearance-request] |
| U19 | ~~UBL element order is exactly the samples'~~ | **Closed** (review): confirmed against the UBL 2.1 XSD by the reviewer; both official samples are reproduced byte for byte |
| U20 | No solution-provider registration is needed (Q10) | PRD-cited, not re-read |
| U21 | `line_void`/`order_void` are strictly pre-issuance (Q7) | Schema read, not an audit |
| U22 | Wave 25 threshold/date (PRD) | Third-party source in the PRD; not re-verified |
| U23 | `Clearance-Status` header value: `0` on a reporting call, `1` on a clearance call | The header is required on both [API]; the documents list both values without saying which call takes which |
| U24 | An empty `cac:AccountingCustomerParty` is acceptable on a walk-in simplified invoice | The only official simplified sample names a buyer |
| U25 | A net unit price written to six decimals (when net ÷ quantity does not terminate) passes the price × quantity checks | Not exercised by any sample |
| U26 | Per-line VAT (KSA-11) may be a largest-remainder share of the document VAT rather than each line's own rate × net | [XML §10] fixes BT-110 at document level; the line rule was not found |
| U27 | `cbc:PayableRoundingAmount` (BT-114) of ±0.01 is accepted on a simplified invoice, and QR tag 4 remains the total *with VAT* (BT-112) rather than the amount payable | [DD] lists BT-114 as optional for every type and [XML BR-CO-16] defines it; no official sample carries one |
| U28 | Delivery fee as a standard-rated, VAT-inclusive line (D11) | Tax question for the adviser |

---

## 15. Testing strategy

- **Official vectors** (read from `docs/references/zatca/api-samples/`, one copy): hash ×5, certificate
  digest ×5, signed-properties digest ×5, signature verify ×1, QR decode ×5,
  genesis PIH.
- **Round trip:** every generated document is re-parsed and re-hashed by the
  reader that reproduces the official digests; its signature is verified with
  the test certificate; its QR is decoded and compared with the XML.
- **Structure:** the generated simplified invoice is compared element-path by
  element-path with [SAMPLE reporting] (same paths, same order).
- **Test key:** a throwaway secp256k1 key and self-signed certificate
  generated for tests only (`zatca/test-support/`), never a real CSID.
- **DB:** RLS isolation for the three tables; chain allocation under
  concurrency (N parallel finalizations → ICVs 1..N, each PIH = predecessor's
  hash); idempotent enqueue; reject → corrected row.
- **Provider/worker:** fake transport returning each documented status.
- **Regression:** the whole existing suite, ETA included, stays green.

---

## 16. Implementation status (2026-12-06, after review round 1)

| Plan stage | State |
|---|---|
| 0 — spec, plan, primary sources | Done |
| 1 — pure library (`xml`, `hash`, `sign`, `qr`, `chain`, `ubl`, `stamp`) | Done; official vectors reproduced (§2), including the official credit note |
| 2 — schema, migrations `0056`–`0057`, RLS | Done |
| 3 — order mapping, transport, provider | Done; the HTTP transport has only ever been called against a recording `fetch` |
| 4 — enqueue, finalize, worker (own route and schedule), sale/refund hooks | Done for simplified invoices and simplified credit notes |
| 5 — onboarding (`csr`, `zatca-onboarding`: registration, device, compliance CSID, checks, production CSID, renewal, retirement) | Done against a fake ZATCA. **Never run against ZATCA** — that needs the owner's portal one-time password |
| 6 — owner dashboard, POS receipt, storefront order page | Done (`src/app/dashboard/fiscal/zatca/`, `apps/pos` `Receipt.tsx`, `/order/[token]`). Logic is unit-tested; **no page was viewed in a browser**, and `next build` could not complete in the build sandbox (Google Fonts download) |
| 7 — standard invoices / clearance UI | Not started (provider path exists and is tested against a fake) |
| 8 — readiness and launch gates | Partly: 15 % default, SAR-only registration, VAT warning on the tax settings page, production archive gate, delivery-fee decision. Not done: VAT categories `Z`/`E`/`O`, credit note on post-payment cancellation, the archive store itself, KMS, expiry alerts by notification, SDK validator in CI |
| 9 — offline issuance | Not started; a Saudi till that is offline is **not yet refused** a sale (§8 launch behaviour is unbuilt) |

### What a Saudi tenant gets today

Register → add a device → paste the Fatoora one-time password → the device is
onboarded and the tenant goes live. From then on every paid sale is issued a
signed simplified tax invoice at the till (QR on the receipt, the order page
and reprints) and reported to ZATCA by the 15-minute worker; refunds issue
credit notes; anything that cannot be issued or sent is visible to the cashier
(pending / could not be issued), to the customer (the same, without a reason)
and to the owner (cause, re-queue, corrected document, 24-hour warning).

### Known gaps in what was built

- **Reprint slip** (POS sales history) shows the tax-invoice header and QR but
  not the VAT total line: the reprint payload does not carry VAT.
- **Purchasing screens** still print `EGP` and purchase orders default to
  `EGP` for every tenant — a purchasing-domain gap, not a tax-invoice one.
- **`orders.vat_amount` excludes the VAT inside a delivery fee** (D11), so
  ServeOS's own VAT analytics under-report it for Saudi delivery orders.
- **The owner sees `last_error` under "Technical detail"** on the dashboard; for
  deployment causes it can name a server setting. Alerts and audit rows do not.
- The till's "fetching fiscal code…" hint and the B2B buyer form stay ETA-only.
