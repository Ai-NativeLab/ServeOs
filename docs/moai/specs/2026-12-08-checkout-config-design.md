# Checkout configuration — design (G4, issue #226)

**Status:** decided. **Date:** 2026-12-08. **Plan:** `docs/moai/plans/2026-12-08-checkout-config.md`.
**Base:** `feat/225-coupons-promotions` (Arabic/English storefront, customer accounts, coupons).

Today the checkout asks for a fixed set of fields (name, phone, notes, and the ETA
tax-receipt email for fiscal tenants) and delivery areas are a flat, merchant-named
list per branch. This package makes the fields a per-store registry and gives areas
a governorate level, without changing how an order is priced or placed.

## 1. Field registry

New module `src/server/checkout-config` (barrel `index.ts`), one tenant table
`checkout_fields` (FORCE RLS, `tenant_id`), one row per field key the merchant has
touched. A store that never opened the settings page has **no rows** and gets the
built-in defaults — no backfill, no seed.

| Column | Meaning |
|---|---|
| `key` | One of the fixed keys below. Unique per tenant. |
| `label_en`, `label_ar` | Merchant's label. Null = the built-in label (from the storefront dictionary). |
| `placeholder_en`, `placeholder_ar` | Null = the built-in placeholder (or none). |
| `required`, `active` | Booleans. |
| `position` | Integer; the form renders active fields in ascending order. |

### Keys (decided)

| Key | Default | Rules |
|---|---|---|
| `name` | active, required, 1st | Always active, always required (cannot be switched off). |
| `phone` | active, required, 2nd | Always active, always required. Country mobile rule as today. |
| `notes` | active, optional, 3rd | ≤ 500 characters. |
| `phone2` | off | "Second phone". Same country mobile rule when filled. |
| `email` | off | Shape check (`isEmailShaped`), ≤ 254. See §2. |
| `national_address` | off, **SA stores only** | Saudi short national address: 4 letters + 4 digits (`RRRD2929`), spaces ignored, stored upper-case. |
| `custom_1` … `custom_3` | off | Free text ≤ 200. Activating one needs both an English and an Arabic label. |

Labels ≤ 60 characters, placeholders ≤ 80. Lengths for name (120), phone (40) and
email (254) match the existing `FIELD_LIMITS` in `src/app/subscribe/enquiry-input.ts`;
the ordering module has no length limits of its own today, so these become the
order field limits (`CHECKOUT_FIELD_LIMITS` in `src/lib/checkout-fields.ts`).

The delivery **area** and **address** are not registry fields: they belong to the
delivery choice (shown only for delivery) and `placeOrder` already requires them.

### Rules shared by browser and server

`src/lib/checkout-fields.ts` (pure, client-safe) holds the keys, defaults, limits,
`resolveCheckoutFields(rows, country)` and `validateCheckoutAnswers(fields, answers, country)`.
The form and the order route call the same validator, so a refusal the browser
does not catch is impossible except by a hand-written client.

### Server enforcement

`/api/orders` loads the store's resolved fields and validates the body's
`checkoutFields` object (plus `customerName`, `customerPhone`, `notes`) before
`placeOrder`. A refusal is a 422 with code `checkout_field_required` or
`checkout_field_invalid`, worded in the request's language with the field's own
label. An inactive field's value is dropped, never stored. `placeOrder` itself is
unchanged except for one optional input, `checkoutAnswers`, so POS and WhatsApp
orders behave exactly as before.

### Storage on the order

New nullable `orders.checkout_answers jsonb`: an array of
`{ key, labelEn, labelAr, value }` for the non-column fields (`phone2`, `email`,
`national_address`, `custom_*`) that were answered. Labels are snapshotted so a
later relabel does not rewrite history. Name, phone and notes keep their columns.
Adding a nullable column with no default is a catalogue-only change in Postgres
(no table rewrite, a momentary lock).

Shown on the dashboard order page under "Checkout details". **Printable slips do
not exist on this base** (they arrive with G7); the answers are on the order for
them to read.

## 2. Email (decided)

`orders.customer_email` is purpose-limited to the customer's own ETA document. The
registry's `email` field is the order's contact address and is stored in
`checkout_answers`. For a fiscal tenant (EG + ETA active) the checkout shows **one**
email input: the registry field when active, otherwise the existing optional
tax-receipt field; either way the same value is also sent as `customerEmail`, so
the customer still gets their receipt. Neither copy may be used for marketing.

## 3. Structured areas — governorate, then area (decided: extend, not replace)

Structured areas **are** the existing per-branch `delivery_areas`, extended with a
governorate level. One area model means `placeOrder`, the WhatsApp runner, the order
snapshot (`delivery_area_name_snapshot`) and every report keep working unchanged.

- New tenant table `delivery_governorates` (FORCE RLS): `code` (built-in key such as
  `EG-C`, null for a merchant-made one; unique per tenant when set), `name_en`,
  `name_ar`, `sort_order`.
- `delivery_areas.governorate_id` — new **nullable** FK, `ON DELETE SET NULL`.
- **Migration of existing areas:** none needed. Every existing row keeps its fee,
  minimum, ETA, branch and id; its governorate is null. Adding a nullable FK column
  rewrites nothing. Orders keep pointing at the same area ids.
- **Checkout:** when any active area of the branch has a governorate, the shopper
  picks a governorate, then an area in it; areas with no governorate are listed
  under "Other areas". When none has one, the single area list is shown as today.
  The fee, minimum and ETA shown are the chosen area's, exactly as today.
- **Default lists:** `src/server/checkout-config/default-areas.ts` — Egypt's 27
  governorates with their main cities/districts, and Saudi Arabia's 13 regions
  with their main cities, in English and Arabic. The list offered is the store's
  country's.
- **Import:** on Settings → Fulfillment, per branch: choose governorates and a fee,
  minimum and ETA; the import creates the governorates (once per store, matched by
  `code`) and their areas in that branch, **active**, skipping any area name the
  governorate already has in that branch. The merchant then edits each area's fee,
  minimum, ETA, governorate and active flag inline. Audited as one
  `branch.delivery_areas.imported` event.

## 4. Dashboard

Settings → **Checkout** (`/dashboard/settings/checkout`), gated by the existing
`fulfillment:manage` (the same people who set delivery areas and payment methods).
Each field: active and required toggles, labels and placeholders in both languages,
move up / move down. Every save and move goes through the service and emits
`checkout_config.updated` (or `checkout_config.reordered`). Name and phone render
with their toggles locked.

## 5. Out of scope

- Field types beyond text/phone/email (selects, checkboxes, dates).
- Per-branch field sets; per-fulfilment-type fields.
- Printable slips (G7). The WhatsApp chat checkout and POS do not ask registry fields.
- Map pins / coordinates for areas; courier zones (S6).
- Moving the address into the registry.
