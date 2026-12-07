# Catalog upgrades (G9, issue #230) — design

Status: decided, 2026-12-07. Branch `feat/230-catalog-upgrades`, stacked on the
storefront stack (`feat/260-customer-accounts`). Programme plan: section G9 of
`docs/moai/plans/2026-12-06-easyorders-parity-program.md`.

**Done when:** a merchant uploads a catalog from a spreadsheet and a buyer's
approved review shows on the product.

## Starting point

- `products.image_url` holds one image. Every reader (storefront cards and
  sheets, dashboard list, POS catalog, WhatsApp menu) reads that column.
- `deleteProduct` is a hard delete. `product_tax_codes` and
  `product_inventory_links` cascade with it; `order_items.product_id` has no
  foreign key, so order lines survive but point at nothing.
- Only `is_published` hides a product. No bulk edit, no import/export, no
  reviews, no stock alerts.
- Open PR #209 (`feature/192-item-promotional-discounts`) adds
  `sale_price`, `discount_percent`, `discount_starts_at`, `discount_ends_at`,
  `discount_active` and `computeEffectivePrice()`. This package does **not**
  touch any of those (see "Compatibility with #209").

## 1. Several images per product

- New tenant table `product_images (id, tenant_id, product_id → products
  cascade, url, sort_order, created_at)`, FORCE RLS, index
  `(product_id, sort_order)`.
- **Primary image = position 0.** `products.image_url` is kept as a mirror of
  the primary, rewritten in the same transaction by every image mutation. So
  every existing reader (POS, WhatsApp, cards, dashboard list, PWA) keeps
  working with no change.
- Limit: **8 images per product** (`MAX_PRODUCT_IMAGES`).
- Upload reuses `/api/media-upload` unchanged: type `product`, JPG/PNG/WebP/GIF,
  5 MB, public bucket `media`, path `<tenant>/product/<uuid>.<ext>`. Product
  images are public product media, unlike payment receipts (private bucket,
  signed reads). The service accepts `http(s)` URLs (the existing field also
  allows a pasted URL) and root-relative paths on our own site (the demo seed's
  committed photos); `javascript:`, `data:` and `//host` are refused.
- Service (`src/server/catalog/images.ts`): `listProductImages`,
  `addProductImage`, `removeProductImage`, `reorderProductImages` (full
  ordered id list, must be a permutation), `setPrimaryProductImage`. Each
  emits one audit event and bumps the catalog version.
- `createProduct({imageUrl})` stores it as image 0. `updateProduct({imageUrl})`
  keeps its old meaning for existing callers: a URL makes that image the
  primary (added if new); `null` removes the primary.
- **Migration of existing images:** the migration inserts one
  `product_images` row (position 0) for every product with an `image_url`. It
  runs per tenant inside a `DO` block that sets `app.tenant_id`, because both
  tables are FORCE RLS and the migration role does not bypass it.
- Removing an image does not delete the storage object (the single-image field
  never did either). Storage garbage collection is out of scope.
- Storefront: `PublishedMenu` products gain `images: string[]` (primary first).
  Both product sheets render `ProductGallery`: CSS scroll-snap track (native
  swipe on phones), previous/next buttons, dot buttons, ← → keys when the
  gallery has focus (mirrored under RTL), `aria-roledescription="carousel"`,
  each slide labelled "Image n of m" in both languages. One image renders as
  before (no controls).

## 2. Archive instead of hard delete

- New nullable column `products.archived_at timestamptz` (no default → no table
  rewrite).
- `archiveProduct`: sets `archived_at = now()` and `is_published = false`.
  `restoreProduct`: clears `archived_at`; the product comes back as a **draft**
  so the merchant re-checks it before republishing. Both audited
  (`catalog.product.archived` / `catalog.product.restored`) and bump the
  catalog version (POS and WhatsApp refresh on that).
- Hidden everywhere a shopper or till sees products: `getPublishedMenu`
  (storefront, POS `/api/pos/v1/catalog`, WhatsApp runner) and the live-line
  lookup in `placeOrder`, and WhatsApp reorder all add `archived_at IS NULL`.
  `updateProduct` refuses `isPublished: true` on an archived product
  (`ProductArchivedError`). POS offline replay already falls back to the till's
  snapshot for an unpublished product, so an offline sale made before the
  archive still lands.
- History is untouched because the row stays: order lines, reports, stock
  ledger, inventory links and `product_tax_codes` (fiscal documents) all keep
  resolving.
- `listProducts` excludes archived products by default; `listArchivedProducts`
  feeds `/dashboard/menu/archived` (restore, and permanent delete where
  allowed).
- Plan quota counts **non-archived** products (archive replaces delete, and
  delete freed quota). Restore re-checks the quota.
- **Hard delete decision:** kept, **only for products that were never sold**
  (no `order_items` row on any channel — POS sales are orders too).
  Otherwise `deleteProduct` throws `ProductHasHistoryError` ("archive it
  instead"). The product page's button becomes "Archive"; permanent delete is
  offered only on the archive list and only for never-sold products.

## 3. Bulk edit

- `/dashboard/menu/bulk`: tick products (filter by category), choose **one**
  change, **Preview**, then **Apply**.
- Changes:
  - regular price: **set** to an amount, or **adjust by percent** (±), or
    **adjust by amount** (±). Result rounded **half away from zero to 2
    decimals** (minor unit), computed in integer cents by
    `applyPriceChange()` in `src/lib/order-totals.ts`. A result below 0.01 is
    an error for that product. Variant prices and branch price overrides are
    not changed (variant prices are absolute; edit them per product or by
    import).
  - category (must be one of the tenant's categories),
  - published / draft,
  - availability at one branch (available / unavailable; an existing branch
    price override is kept either way).
- Preview returns before → after per product and an error per product where
  the change is invalid; **Apply** recomputes server-side (the preview is not
  trusted), refuses if any product errors, and refuses if the catalog version
  moved since the preview ("the catalog changed, preview again").
- One transaction; **exactly one audit event per product**
  (`catalog.product.bulk_updated`, metadata `{field, before, after}`), one
  catalog-version bump. Max 500 products per apply. Archived products cannot
  be selected.

## 4. Spreadsheet import and export (CSV)

- **Export** `GET /api/menu/export.csv` (menu:manage): UTF-8 with a byte-order
  mark (Excel opens Arabic correctly), CRLF, RFC 4180 quoting. Columns:

  `sku, name_en, name_ar, description_en, description_ar, category_en,
  category_ar, price, published, brand, track_stock, stock, variant_sku,
  variant_name_en, variant_name_ar, variant_price, variant_stock`

  One row per product; a product with variants has one row per variant, the
  product columns repeated. Archived products are not exported.
- **Formula injection:** any exported cell beginning with `=`, `+`, `-`, `@`,
  tab or carriage return is prefixed with `'`. Import strips that one guard
  character back off, so an export round-trips.
- **Import** (`/dashboard/menu/import`): upload a CSV (max **900 KB** — under Next's 1 MB
  server-action body limit the file travels through — and max **2,000 data
  rows**). Header must contain `sku`, `name_en`, `name_ar`,
  `price`, `category_en`; unknown columns are an error. Arabic-Indic digits are
  accepted in numbers.
- Blank cells on an update leave the stored value unchanged (an empty
  description column never wipes a description). On a create they are empty.
- Rows are matched **by product SKU** among non-archived products: found →
  update, not found → create. SKU is required on every row. A SKU that
  matches an archived product, or two live products, is a row error.
- **Validation preview** lists every row with its action (create / update)
  and every error; nothing is written. **Apply** re-parses and re-validates
  the same file in one transaction and writes **all rows or none**; it refuses
  if the catalog version moved since the preview. Plan quota is checked for
  the number of new products.
- Categories are matched by English name (case-insensitive); a missing one is
  created (Arabic name from `category_ar`, else the English name).
- **Variants:** importable only where the vertical has the `variants`
  capability (retail, pharmacy, timber). Matched by `variant_sku` within the
  product; new SKUs create variants; variants absent from the file are left
  alone (import never deletes). On a restaurant tenant the variant columns
  must be empty.
- **Stock:** `track_stock` / `stock` (product without variants) and
  `variant_stock` are applied through the same path as the dashboard stock
  box (legacy column + ledger reconciliation) and require the `inventory`
  capability; blank stock leaves stock unchanged.
- **Not importable:** modifier groups and options (a nested tree with
  selection rules — kept in the product editor), images, unit of measure /
  dimensional pricing, branch availability and price overrides, prescription
  flag, featured flag, sale prices from #209. Each is left unchanged on update.
- Audit: each created/updated product emits `catalog.product.created` /
  `catalog.product.updated` with `source: "import"`, plus one
  `catalog.import.applied` summary.

## 5. Reviews and ratings (`src/server/reviews`)

- Tenant table `product_reviews (id, tenant_id, product_id, order_id,
  order_item_id UNIQUE, customer_id null, reviewer_first_name, rating 1–5,
  body ≤ 1000 chars null, status pending|approved|hidden, reply ≤ 1000 null,
  replied_at, moderated_at, moderated_by_user_id, created_at)`, FORCE RLS.
- **Who can review:** the holder of a **completed** order's status link
  (`/order/<token>` — the same proof of purchase the order page already
  relies on; works for guests and account holders alike). One review per
  order line (`order_item_id` unique), so a product bought twice can be
  reviewed twice, once per purchase.
- Reviewer shown by **first name only** (first word of the order's customer
  name). Text is plain: tags and control characters are stripped and
  whitespace collapsed before storing; React escapes on render.
- **Rate-limited** through the customer rate ledger (kind `review`): 20 per
  client address per hour, 30 per order per day.
- **Moderation:** every review starts `pending`. `/dashboard/menu/reviews`
  (menu:manage, linked from the catalog tools row) lists by status; approve, hide, reply. Each action audited
  (`review.approved`, `review.hidden`, `review.replied`; submission is
  `review.submitted` with actor `customer`).
- **Average and count:** computed from approved reviews only;
  `PublishedMenu` products gain `rating: { average, count } | null`, shown on
  the product sheet; the sheet loads the latest 20 approved reviews (with the
  merchant's reply) when opened.
- All shopper strings in `en.ts` and `ar.ts`.

## 6. "Tell me when it's back" (`src/server/stock-alerts`)

- Tenant tables `back_in_stock_requests (id, tenant_id, product_id cascade,
  email, customer_id null, locale, status open|notified|cancelled,
  unsubscribe_hash, created_at, notified_at, closed_at)` with a unique open
  request per (tenant, product, email), and `back_in_stock_optouts (tenant_id,
  email_hash)`. Both FORCE RLS.
- Shown on an out-of-stock product (product level; a single out-of-stock
  variant of an otherwise available product is out of scope). A signed-in
  customer with a **verified** email is subscribed with the account email (no
  field); everyone else types an email.
- **Limits:** at most 10 open requests per address per store; rate kind
  `back_in_stock`: 10 per address per day, 20 per client address per hour.
  A repeated request for the same product and address is a no-op success.
- **Sending:** `processBackInStock(tenantId)` finds open requests whose
  product is published, not archived and in stock (the storefront's own
  in-stock rule), and in one transaction marks each `notified` and queues one
  email in the existing `notification_outbox` (template `back_in_stock`,
  rendered with the email module's layout, which escapes merchant text). The
  outbox worker sends it with the row id as idempotency key, so one request
  yields one email. Triggered right after a dashboard stock/product/variant
  edit, bulk edit and import (followed by a drain scoped to that tenant), and
  on the daily worker tick for every tenant (catches refund and cancellation
  restocks).
- **Unsubscribe:** every email has a link to `/back-in-stock/unsubscribe`;
  confirming (a POST, so mail scanners that prefetch links do nothing)
  cancels every open request for that address at this store and records an
  opt-out. Later guest requests for an opted-out address are accepted
  silently and dropped (no oracle); a signed-in verified owner of the address
  clears the opt-out by subscribing.
- **Merchant demand:** `/dashboard/menu/demand` lists products with open
  request counts and the oldest request date; addresses are not shown.

## Compatibility with #209 (sale prices)

Bulk price edit and import set the **regular price** (`base_price`) only;
they never read or write the sale columns. Once both merge:
`computeEffectivePrice()` applies a percentage sale on top of the new regular
price automatically; a fixed `sale_price` applies only while it is below the
regular price, so lowering the regular price to or under a fixed sale price
silently ends that sale on the storefront. The bulk preview should then warn
on those rows — a follow-up once #209's columns exist on this branch's base.

## Migrations

No rule about large tables is written in `docs/getting-started/codebase-conventions.md`
or `docs/references/environments.md` on the base branch. We still follow the
safe shape: the only change to an existing table is one nullable column with
no default on `products` (catalogue-only lock, no rewrite); no index is built
on an existing table; the image backfill is an `INSERT … SELECT` into a new
table. New tables' foreign keys to `orders`, `order_items` and `products` take
a brief SHARE ROW EXCLUSIVE lock on the referenced table while the (empty) new
table is validated — momentary, no scan of the large table. RLS blocks are
hand-appended per `drizzle/0019_*`.

## Out of scope
Retention of closed back-in-stock requests (they hold the shopper's address;
a purge beside `purgeCustomerSecurityData` is a follow-up);

Storage clean-up of removed images; image upload in bulk; variant-level stock
alerts; review photos; review voting; editing a submitted review; exporting
modifiers; XLSX (CSV only); sale prices in bulk edit/import (lives with #209).
