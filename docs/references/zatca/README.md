# ZATCA e-invoicing — primary source documents

Official ZATCA specifications underpinning **[PRD-003 — ZATCA E-Invoicing Compliance](../../prds/prd-high-zatca-einvoicing.md)**, captured **2026-07-28**.

These are kept in-repo deliberately. ZATCA supersedes its documents (the Detailed Technical Guidelines is already at Version 2) and re-publishes at the same URLs, so "the version we designed against" is not otherwise recoverable. Every claim marked ⭐ in PRD-003 traces to one of these files.

## Contents

| File | Source document | Used for |
|---|---|---|
| `tech-guidelines.txt` | E-invoicing **Detailed Technical Guidelines**, Version 2 (Nov 2022) | Onboarding (§3), **deployment scenarios (§3.5)**, reporting & clearance (§4), signing (§5), QR/TLV (§6), business FAQ (§7) |
| `xml-standard.txt` · `xml-standard.pdf` | **XML Implementation Standard** v1.2 (19 May 2023), 72pp | Invoice type codes & subtypes (§11.2.1), VAT category codes (§11.2.4), calculation (§9), rounding (§10) |
| `data-dictionary.tsv` · `data-dictionary.xlsx` | **Electronic Invoice Data Dictionary** (19 May 2023) | 150 business terms with per-document-type Mandatory/Conditional/Optional status and exact UBL paths |

| `security-features.txt` · `security-features.pdf` | **Security Features Implementation Standards** v1.2 (19 May 2023), 27pp — added 2026-12-06 | Cryptographic stamp profile and XAdES structure (§2), CSR subject fields (§2.2.2 Table 1), previous-invoice hash (§3), QR TLV (§4), API authentication (§5) |
| `api/*.json` | **Developer-portal OpenAPI documents**, "e-Invoicing Sandbox Release (2.1.0)" — fetched 2026-12-06 | Compliance CSID, compliance invoice check, production CSID (onboarding), renewal, reporting, clearance: paths, headers, bodies, status codes, example responses |
| `api-samples/*` | The signed invoices and the CSR that the OpenAPI documents embed as examples (base64-decoded, otherwise untouched) | The only official test vectors we hold: invoice hash, certificate digest, signed-properties digest, signature, QR TLV, CSR layout. See the design spec §2 |

The `.txt` and `.tsv` files are extracted derivatives — diffable, greppable, and what the analysis actually used. The `.pdf`/`.xlsx` are the originals as downloaded.

## The two things these documents corrected

Both were wrong in every third-party integration guide consulted, and both would have caused a failed build:

1. **`383` is a debit note, not a simplified invoice.** Standard and simplified are *both* type code `388`; the distinction is the subtype in `InvoiceTypeCode/@name` (`01` standard, `02` simplified). — *XML Implementation Standard §11.2.1*
2. **The CSID does not have to sit on each till.** For a centralised cloud server it is one per taxpayer plus one per document sequence, and dumb terminals need none provided the server stamps and applies the QR before the receipt reaches the customer. — *Detailed Technical Guidelines §3.5.1, §3.5.4*

## Reproducing the extracts

Requires `poppler` (`brew install poppler`).

```bash
# Detailed Technical Guidelines
curl -sL -o tech-guidelines.pdf \
  "https://zatca.gov.sa/en/E-Invoicing/Introduction/Guidelines/Documents/E-invoicing-Detailed-Technical-Guideline.pdf"
pdftotext -layout tech-guidelines.pdf tech-guidelines.txt

# XML Implementation Standard
curl -sL -o xml-standard.pdf \
  "https://zatca.gov.sa/ar/E-Invoicing/SystemsDevelopers/Documents/20230519_ZATCA_Electronic_Invoice_XML_Implementation_Standard_%20vF.pdf"
pdftotext -layout xml-standard.pdf xml-standard.txt

# Data Dictionary — sheet 2 ("Data dictionary") to TSV
curl -sL -o data-dictionary.xlsx \
  "https://zatca.gov.sa/ar/E-Invoicing/SystemsDevelopers/Documents/20230519_EInvoice_Data_Dictionary%20vF.xlsx"
python3 - <<'PY' > data-dictionary.tsv
import zipfile, xml.etree.ElementTree as ET
NS='{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
z=zipfile.ZipFile("data-dictionary.xlsx")
ss=["".join(t.text or "" for t in si.iter(NS+'t'))
    for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall(NS+'si')]
for row in ET.fromstring(z.read("xl/worksheets/sheet2.xml")).iter(NS+'row'):
    vals=[]
    for c in row.findall(NS+'c'):
        v=c.find(NS+'v')
        vals.append("" if v is None else (ss[int(v.text)] if c.get('t')=='s' else (v.text or "")))
    print("\t".join(x.replace("\n"," ").strip() for x in vals))
PY
```

Useful column indices in `data-dictionary.tsv`: `1` business term · `8` UBL tag · `15` standard tax invoice status · `18` **simplified invoice status** · `M`/`C`/`O`/`NA`.

```bash
# e.g. the 50 fields mandatory on a simplified invoice
awk -F'\t' 'NR>3 && $18=="M" {print $1"\t"$8}' data-dictionary.tsv
```

## Reproducing the 2026-12-06 additions

```bash
# Security Features Implementation Standards
curl -sL -A "Mozilla/5.0" -o security-features.pdf \
  "https://zatca.gov.sa/ar/E-Invoicing/SystemsDevelopers/Documents/20230519_ZATCA_Electronic_Invoice_Security_Features_Implementation_Standards_vF.pdf"
pdftotext -layout security-features.pdf security-features.txt

# OpenAPI documents the developer portal (sandbox.zatca.gov.sa/IntegrationSandbox) renders.
# Public, no login. fileId is one of the six below.
for id in COMPLIANCE_CSID COMPLIANCE_INVOICE ONBOARDING RENEWAL REPORTING CLEARANCE; do
  curl -sL -H "Accept: application/json" -o "api/$(echo $id | tr 'A-Z_' 'a-z-').json" \
    "https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal/users/api/v1/swagger/render?fileId=$id"
done
```

`api-samples/` files are the `invoice` / `clearedInvoice` / `csr` example values of those documents,
base64-decoded:

| File | Taken from |
|---|---|
| `reporting-request-simplified-invoice.xml` | `reporting.json` → request example `reported` (`invoiceHash` `vLGQoYNo…`) |
| `clearance-request-standard-invoice.xml` | `compliance-invoice.json` → request example (same document as the clearance request example) |
| `clearance-response-200-cleared.xml` | `clearance.json` → response `200` example `clearedInvoice` |
| `clearance-response-202-cleared-with-warnings.xml` | `clearance.json` → response `202` example `clearedInvoice` |
| `compliance-csid-request.csr` | `compliance-csid.json` → request example `csr` |

The certificates and "secret" values inside these documents are ZATCA's published examples, not credentials.

## Still not retrieved

**The SDK (Compliance and Enablement Toolbox) and its sample invoices.** The download link on
zatca.gov.sa and in the developer portal points at `sadzit.sharepoint.com`, which as of 2026-12-06
redirects to a Microsoft sign-in. Nothing was signed into. Nothing ServeOS generates has therefore
been run through ZATCA's validator.


PRD-003's remaining ○-marked claims — **prohibited functions, archiving/retention, and penalties** — live in the **E-Invoicing Regulation** and the **Controls, Requirements, Technical Specifications and Procedural Rules** (the Resolution). Neither is here. See PRD-003 Appendix D.

Also not retrieved: the **Security Features Implementation Standards** (19 May 2023), which holds cryptographic detail beyond what the Technical Guidelines cover.

## Not legal advice

Engineering research from public documents. PRD-003 requires review by a qualified Saudi tax adviser before any commercial commitment.
