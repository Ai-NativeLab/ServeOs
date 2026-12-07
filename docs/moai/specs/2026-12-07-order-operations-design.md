# Order Operations (G7) — Design

**Date:** 2026-12-07 · **Status:** implemented on `feat/227-order-operations`
· **Issue:** #227 (work package G7 of #214) · **Plan:**
`docs/moai/plans/2026-12-07-order-operations.md`

**Done when:** a staff member can find, annotate, print and export fifty orders
without opening each one.

Every section states the decision taken and, where it is a judgement call, what
would change it. Nothing here is a menu.

---

## 1. Verified starting point (origin/main, `dee83e9`)

- `/dashboard/orders` renders `OrdersTable`: four client-side tabs over
  `listOrders(limit 100)`, polled / realtime-refreshed through
  `/api/dashboard/orders`.
- `/dashboard/orders/history` filters **paid** sales by date, order number,
  phone, amount and cashier id (`listSales`, offset pages of 50).
- `orders` has three hand-appended indexes (migration 0037, not declared in the
  Drizzle schema): `(tenant_id, branch_id, placed_at)`, `(tenant_id,
  order_number)`, `(tenant_id, customer_phone)`.
- A POS sale is an `orders` row that stays `status = 'pending'` with
  `payment_status = 'paid'`; the status column is the fulfilment axis only.
- Stock is **deducted at placement** (`deductForOrderLine`, FIFO ledger); there
  is no separate reservation. Cancel/reject reverses the ledger rows
  (`reverseOrderDeductions`, idempotent per ledger row).
- The only note on an order is the customer's (`orders.notes`).
- `users` is a control table (no RLS), read through the global `db`.

## 2. Surfaces

| Surface | Route | Gate |
|---|---|---|
| Order list: search, filters, pagination, selection, bulk bar, assignee column, WhatsApp link, export button | `/dashboard/orders` (replaces the client-filtered queue) | `orders:manage` |
| Order detail: staff notes, assignee, edit entry point, print links, WhatsApp link, edit history | `/dashboard/orders/[id]` | `orders:manage` |
| Edit an order | `/dashboard/orders/[id]/edit` | `orders:edit` |
| Invoice / packing slip | `/dashboard/orders/[id]/print/invoice`, `/print/packing-slip` | `orders:manage` |
| CSV export | `GET /api/dashboard/orders/export` | `orders:export` |

`/dashboard/orders/history` and `/api/dashboard/orders` are left untouched.

**One list, not two.** The live queue and the searchable list are the same
page. The four quick tabs survive as server-side links (`?view=pending` …), the
page stays live through `router.refresh()` on `orders.changed` / `sync.applied`
realtime events with the same poll fallback as today. *Would change it:* a
kitchen-display use case that needs sub-second card updates on a wall screen —
that is a separate screen, not a reason to keep search client-side.

## 3. Permissions

| Permission | owner | manager | staff | pharmacist | Covers |
|---|---|---|---|---|---|
| `orders:manage` (existing) | yes | yes | yes | yes | list, search, bulk status change, staff notes, assign / unassign, print, WhatsApp link |
| `orders:edit` (new) | yes | yes | no | no | edit an order's content |
| `orders:export` (new) | yes | yes | no | no | CSV export |

Bulk status change needs nothing new: it performs the single transition staff
already perform, once per order. Assignment is open to everyone who can manage
orders (a small shop self-organises; claiming and handing over are the same
action). *Would change it:* a merchant asking that staff may only claim for
themselves — that is an `orders:assign` permission and a one-line check.

## 4. Data model (migrations 0056 and 0057)

```
orders
  + assigned_user_id  uuid null  → users(id) ON DELETE SET NULL
  + assigned_at       timestamptz null
  + is_open           boolean not null default true
                      -- kept in step with status by trigger orders_set_is_open:
                      -- status NOT IN ('completed','rejected','cancelled')

order_notes            (RLS, tenant-isolated)
  id, tenant_id → tenants, order_id → orders ON DELETE CASCADE,
  author_user_id uuid null → users ON DELETE SET NULL,
  author_name text not null        -- snapshot: a deactivated/deleted author still reads
  body text not null, created_at timestamptz

order_edit_events      (RLS, tenant-isolated)
  id, tenant_id → tenants, order_id → orders ON DELETE CASCADE,
  edited_by_user_id uuid null → users ON DELETE SET NULL,
  editor_name text not null,
  changes jsonb not null           -- { before: OrderEditSnapshot, after: OrderEditSnapshot }
  created_at timestamptz
```

- **Notes are append-only.** No edit, no delete: a note is a handover record,
  and "who said what, when" is the point. *Would change it:* a privacy request
  to remove a note — handled by a manager-gated delete with its own audit event.
- **Notes live in their own table** and are read by exactly two things: the
  dashboard order detail and the list's note count. No storefront query, receipt
  DTO or print page selects from `order_notes`; a test pins that the customer
  order payload, the POS receipt DTO and both print pages do not contain a note
  body.
- **Edit history is its own table**, not `order_status_events`: that table's
  `to_status` is NOT NULL and means "the fulfilment status moved". The detail
  page's History merges both, by time.
- The **audit chain** gets `order.note_added`, `order.assigned`,
  `order.unassigned`, `order.edited`, `data.exported`. Audit metadata carries
  field names, ids and money — never a second copy of a name, phone, address or
  note body (the rule `recordCustomerPiiView` already states). The full
  before/after of an edit, including the address, lives in the tenant-scoped
  `order_edit_events` row.

### Migration and locks (#227 review)

Production migrates during the Vercel build while the previous deployment is
still serving, so nothing here may hold a write-blocking lock on `orders` for
longer than a catalog change.

- **0056 (one transaction)** adds the columns, the two tables, the trigger and
  the policies. `is_open` is an ordinary column with a constant default, which
  Postgres stores in the catalog — **no table rewrite** (verified: the table's
  filenode is unchanged after the migration on a 12,000-order database). A
  STORED generated column, the first version of this migration, rewrites the
  whole table under ACCESS EXCLUSIVE. The assignee foreign key is added
  `NOT VALID`, so it does not scan the table either.
- **0057 (`-- migrate:no-transaction`)** validates that foreign key (SHARE
  UPDATE EXCLUSIVE: reads and writes continue), builds the three `orders`
  indexes with `CREATE INDEX CONCURRENTLY`, and backfills `is_open = false` on
  closed orders 5,000 rows per committed batch, per tenant (FORCE RLS: the
  migrating role sees no rows without `app.tenant_id`). The migration runner
  gained this mode for it (`src/db/migration-sql.ts`): each statement commits
  on its own, an INVALID index a failed concurrent build left behind is dropped
  and rebuilt, and the ledger row is written last, so a failure part-way
  resumes on the next run.
- **What still locks:** 0056's `ALTER TABLE orders ADD COLUMN` takes ACCESS
  EXCLUSIVE for a catalog-only change — milliseconds, but it queues behind any
  long-running transaction on `orders` and blocks the writes queued behind it
  while it waits. Do not deploy while a long report or export is running.
- **Why not a partial index on `status`:** it could never be used (enum
  equality and the enum-to-text cast are not leakproof — below). Hence the
  boolean column. Its invariant is one-sided: an open order is never `false`;
  a closed order may read `true` until the backfill reaches it, which costs
  index size, never a wrong answer, because every query pairs `is_open` with
  its status condition.

### Indexes and why

**The constraint that shapes all of this: under RLS, only a leakproof operator
can be an index condition.** Every query on `orders` runs behind the tenant
policy. Postgres will use a condition from the *query* as an index condition —
or to prove a partial index's predicate — only if its operator is marked
leakproof, because an index condition is evaluated before the policy has
filtered the row. `uuid =`, `integer =` and timestamp comparisons are
leakproof. **Enum equality, `LIKE` and `ILIKE` are not.** Checked in
`pg_proc.proleakproof` on Postgres 16 and confirmed in query plans: an index on
`(tenant_id, status, …)` is never used for `WHERE status = 'pending'`; the
plan walks every order the tenant has.

| Index | Serves |
|---|---|
| `orders_tenant_placed (tenant_id, placed_at, id)` | The list order (`placed_at DESC, id DESC`, read as a backward scan) and its keyset cursor; date-range filters; the bounded newest-first walk every text search and low-cardinality filter rides on. |
| `orders_tenant_open_placed (tenant_id, placed_at, id) WHERE is_open` | The live queue — the pending / preparing / ready tabs and the sidebar's pending count. `is_open` is a trigger-maintained boolean column; a bare boolean *is* leakproof, so this partial index is reachable where a status index is not. It holds only orders still in play: tens of rows, however long the history grows. |
| `orders_tenant_assignee_placed (tenant_id, assigned_user_id, placed_at, id) WHERE assigned_user_id IS NOT NULL` | "My orders". Partial: almost every historical row is unassigned. |
| `order_notes_order (order_id, created_at)` | Notes on a detail page; per-order note counts for one list page. |
| `order_edit_events_order (order_id, created_at)` | Edit history on a detail page. |
| existing `orders_order_number (tenant_id, order_number)` | `#123` resolves an order number by equality. |

Ascending on purpose: `.desc()` in Drizzle emits `DESC NULLS LAST`, which does
not match `ORDER BY placed_at DESC` (NULLS FIRST by default) and would be
ignored for ordering. A backward scan of an ascending index matches exactly.

`pendingOrderCount` (run by the dashboard layout on every page) gains
`is_open = true` beside its status condition for the same reason.

**No dedicated index for status as such, channel, payment status, payment
method, fulfilment type or branch.** The enum ones could not be used (above);
all of them have 2–8 values and filter rows on the `(tenant_id, placed_at)`
walk, which stops at the page size.

**Customer-name and phone search are `ILIKE` / `LIKE '%term%'` filters on that
walk, with no trigram index — and a trigram index would not help.** `ILIKE` is
not leakproof, so a `pg_trgm` GIN index on `customer_name` would be ignored
under RLS exactly as the status index was (and would need `CREATE EXTENSION`
inside a migration). The search is instead bounded three ways:
tenant, every other filter, and a newest-first walk that stops at the page
size. Measured in section 10: a common term returns in under a millisecond; a
term matching nothing reads the whole tenant slice, 100–180 ms at 300,000
orders. *Would change it:* a tenant past roughly a million orders, or a p95
search above 300 ms. The fix then is not an index but a search path that does
not sit behind the policy — a `SECURITY DEFINER` function taking the tenant id
explicitly, with a trigram index behind it — which is a security-reviewed
change of its own.

## 5. Search, filters, pagination

`searchOrders(tenantId, filters, { cursor, limit })` in
`src/server/ordering/search.ts`.

- **Free text `q`:** digits (any script, with the separators a pasted phone
  carries) → order number equals **or** phone contains the number's core —
  the subscriber digits without `+20`/`0020`/`+966`/`00966` or the trunk `0`
  (`phoneSearchCore`), so `+2010…` finds a stored `010…` and the reverse
  (#227 review); `#123` is an order number only. Anything else → customer name contains
  (case-insensitive), with `%`, `_` and `\` escaped.
- **The status select is single-valued; the quick tabs are named status sets**
  (`preparing` = confirmed + preparing, `ready` = ready + out for delivery).
  The service accepts any set of statuses.
- **Filters:** status (multi), placed-date range (calendar days in the tenant's
  timezone, inclusive), channel, payment status, payment method, fulfilment
  type, branch, assignee (a user id, or `unassigned`). Unknown enum values are
  dropped, never passed to SQL.
- **Keyset pagination**, newest first, on `(placed_at, id)`; page size 50; the
  query fetches one extra row to know whether an older page exists. **No total
  count**: `COUNT(*)` over a filtered six-figure set costs more than the page
  itself and nobody acts on "page 1 of 2,133". *Would change it:* a reporting
  need for totals — that belongs in analytics, which already aggregates.
- Filters live in the query string through a GET form (the admin-console
  convention), so a filtered list is a shareable, exportable URL.

## 6. Bulk status change

`bulkTransitionStatus(tenantId, orderIds, to, userId, reason?, audit?)` in
`src/server/ordering/bulk.ts`.

- At most **100** orders per call, de-duplicated. More is refused outright
  rather than silently truncated.
- Each order is one call to the existing `transitionStatus`, in its own
  transaction, in the order given: state machine, prescription gate,
  unverified-payment gate, restock on cancel/reject, WhatsApp status queue,
  status event, audit event, realtime publish — unchanged, one per order.
  Fiscal documents are not created by a status transition today (they follow
  payment), so there is nothing fiscal to add; whatever `transitionStatus`
  grows later, bulk inherits.
- A refusal (any `DomainError`) is recorded and the loop continues. A
  non-domain error (a bug, a lost connection) is also recorded against that
  order as `unexpected_error` and the loop continues — one poisoned order must
  not hide the result of the other forty-nine.
- Result: `{ succeeded: [{orderId, orderNumber}], refused: [{orderId,
  orderNumber | null, code, message}] }`, shown in a dialog that lists every
  refusal with its reason.
- The UI offers the union of legal next statuses of the selected orders;
  cancel/reject ask for confirmation.
- **A POS sale is never part of a bulk change** (#227 review). It sits in
  `pending` forever, so "select all → cancel" would cancel and restock till
  sales with no void and no tender reversal. The list does not offer POS rows
  for selection, and `bulkTransitionStatus` refuses them
  (`pos_sale_not_reversible_here`) whatever the target. The single-order path
  refuses a dashboard cancel or reject of a POS sale too: `transitionStatus`
  allows it only when the caller is the till's own API (`origin: "pos"`). A
  till sale is reversed through the POS refund and void flows only.

## 7. Staff notes and assignment

- `addOrderNote(tenantId, orderId, { body }, actor)`: trimmed, 1–2000
  characters. `listOrderNotes(tenantId, orderId)` oldest first.
- `assignOrder(tenantId, orderId, assigneeUserId | null, actor)`: the assignee
  must be an **active** user of this tenant holding `orders:manage` through one
  of their roles; resolved through `db` **before** the tenant transaction opens
  (the two-connections-in-one-request deadlock rule). Assigning to the current
  assignee is a no-op with no event. Any status can be assigned — a completed
  order may still need someone to chase a complaint.
- The list shows the assignee and filters by assignee.

## 8. Editing an order

`editOrder(tenantId, orderId, patch, actor)` in `src/server/ordering/edit.ts`.

### Which statuses are editable, precisely

| Change | Editable while | Why |
|---|---|---|
| **Priced content** — item quantities, added/removed items, fulfilment type, delivery area | `pending` only | `pending` is the only state in which the merchant has not yet accepted the order. Confirmation is the commitment: it is what the WhatsApp status message announces, what ends the customer's right to self-cancel, and what the kitchen starts work from. Changing what was ordered after that is a different conversation (cancel and re-order, or a refund), not a silent edit. |
| **Delivery address text, customer's note** | `pending`, `confirmed`, `preparing`, `ready` | They move no money and no stock, and a wrong flat number is most often discovered when the driver is about to leave. Closed from `out_for_delivery` on: the goods have left, and the record must say where they were sent. |
| Anything | never in `completed`, `rejected`, `cancelled` | Terminal. |

Additional refusals, each with its own error code and bilingual message:

- **POS sales are never content-editable.** A POS sale carries tenders, a
  receipt and shift cash accounting; it is corrected with a refund or a void at
  the till. (It also sits in `pending` forever, so the status rule alone would
  not protect it.)
- **Confirmed payment → the total is frozen.** If `payment_status` is anything
  but `unpaid` or `pending_verification`, a change that would produce a
  different `total` is refused. A change that leaves the total identical is
  allowed.
- **Live fiscal document → priced content is frozen entirely.** If the order
  has an ETA document that is not `rejected`, items, fulfilment type and area
  cannot change at all, even if the total would come out equal: the document
  lists the lines. Address text and the note stay editable.
- **An edit and a fiscal document serialize on the order row** (#227 review).
  The edit holds the row FOR UPDATE from its first read to its commit;
  `enqueueFiscalDocument` and `enqueueCorrectedResubmission` take it FOR SHARE
  before inserting. Either the document waits and is built from the edited
  lines, or the edit waits and then refuses (`fiscal_issued`). The foreign
  key's KEY SHARE lock already gave this while the edit used FOR UPDATE; the
  explicit lock removes the dependence on that. Pinned by
  `edit-races.test.ts`, which also forces an edit against a status change and
  against a payment confirmation in both orders.
- **`pending_verification` is editable, with a warning.** The payment is not
  confirmed, so the rule above does not apply; the edit screen says the
  customer's transfer was made for the previous total. When the total changes,
  `orders.payment_proof_total` records the amount the proof was sent for (the
  first one, across several edits; cleared if the total comes back to it). The
  payments queue shows the mismatch, and `confirmOrderPayment` refuses until
  the confirmer ticks that the transfer covers the new total (#227 review).

### The customer is told (#227 review)

An edit that changes the items or the total of a WhatsApp order enqueues a
chat message with the new total on the edit's own transaction (the existing
status-message queue, worker and 24-hour-window rules). A web customer's
tracking page refetches on the edit's `orders.changed` event. An address or
note correction sends nothing.
- **Prescription orders:** items cannot change when `rx_review_status` is not
  `not_required` (the pharmacist reviewed a script against that basket), and a
  prescription-only product cannot be added to any order by an edit.
- **At least one item must remain.** Emptying an order is a cancellation.

### Stale screens (#227 review)

The edit screen sends the order's `updatedAt` from when it loaded
(`expectedUpdatedAt`). The service compares it with the row it has locked: if
anything changed the order since — another edit, a status change, a payment —
the save is refused with `OrderEditConflictError` ("This order has changed
since you opened it"), which carries the fresh order; the screen reloads with
it. Last-writer-wins would silently undo a colleague's change.

### How money is recomputed

- **Kept lines keep the price the customer was quoted.** A quantity change
  reprices the line from its own snapshot (`unit_base_price` + modifier deltas)
  through `computeLineTotal`; a line discount is kept and capped at the new
  gross.
- **Added lines are priced from the live catalog** by the same resolver
  `placeOrder` uses (extracted to `src/server/ordering/line-resolution.ts` so
  there is one implementation): published, available at the branch, branch
  price override, variant, modifier rules, dimensional pricing.
- **Order-level discount is recomputed from its rule**, by the same code
  `placeOrder` uses (`src/server/ordering/trade-discount.ts`): the customer's
  trade-account percentage of the new items subtotal. That is the only
  order-level discount a web or WhatsApp order can carry today (a manual one
  exists only on a POS sale, never edited here). The first version rescaled the
  stored, rounded discount, which drifted from checkout (7.5% of 10.10 = 0.76,
  edited to 1000.00 gave 75.25 instead of 75.00) and compounded on every edit
  (#227 review). The edited totals equal what `placeOrder` would charge for the
  edited basket — pinned by a test.
- **Delivery fee:** unchanged area and type → the fee quoted at placement;
  a different area or pickup→delivery → that area's live fee (the area must be
  active and belong to the order's branch); delivery→pickup → zero and the
  address is cleared.
- **The area's minimum order is not enforced on an edit.** It exists to stop
  tiny orders being *placed*; when staff remove an out-of-stock item the
  merchant decides whether the smaller order is still worth delivering, and can
  reject it. *Would change it:* merchants reporting staff using edits to get
  round the minimum.
- **VAT and service charge use the tenant's live pricing settings**, through
  `computeOrderTotals` — an edit is a re-quote. The order stores only the VAT
  rate, not `pricesIncludeVat` or the service-charge rate, so the placement
  regime cannot be reconstructed exactly; live settings are the only source
  that cannot drift from `src/lib/order-totals.ts`. Totals are recomputed
  **only** when priced content changes, so fixing an address never moves money.

### How stock is adjusted

Through the inventory module only, on the edit's own transaction:

- Removed line → `reverseOrderDeductions({ orderItemIds: [id] })`, then the
  `order_items` row is deleted.
- Quantity changed → reverse that line's deductions in full, then
  `deductForOrderLine` for the new quantity against the same `order_items` id.
  Reversal is idempotent per ledger row, so a later cancel reverses only the
  second, live set of deductions.
- Added line → insert the row, then `deductForOrderLine`.
- Untouched lines are not touched in the ledger.
- The early out-of-stock refusal is the **order's own channel's** rule, the
  one its checkout applied (`refusesOutOfStock` in `line-resolution.ts`): a web
  or WhatsApp order refuses a sold-out product whatever the tenant's
  `allowNegativeStock` (a till policy). It applies to added lines and to a kept
  line whose quantity goes up; lowering a quantity is never refused (#227
  review — the first version applied the till's rule to added lines only).
- The ledger deduction then applies `allowNegativeStock` exactly as at
  placement; a retail shortfall throws `OutOfStockError` and the whole edit
  rolls back.

### What is recorded

One `order_edit_events` row per edit with `{ before, after }` snapshots (items
with quantity and line total, fulfilment type, area, address, note, subtotal,
VAT, service charge, delivery fee, discount, total), one `order.edited` audit
event (changed field names, item ids and quantities, totals before/after), and
an `orders.changed` realtime publish after commit. An edit that changes nothing
writes nothing.

Concurrency: the edit locks the order row (`SELECT … FOR UPDATE`) and re-reads
status inside the transaction, so it cannot interleave with a confirm.

## 9. Print, export, WhatsApp

**Print.** Two server-rendered pages under the dashboard route and a "Print"
button (`window.print()`). The print stylesheet hides everything and un-hides
the document (`#print-area`) rather than naming the sidebar and top bar, so it
cannot break when the dashboard shell changes. Language is the tenant's `default_locale`; the strings are
a local EN/AR dictionary in `src/app/dashboard/orders/[id]/print/print-copy.ts`
(the storefront dictionaries are not on this branch), with `dir="rtl"` for
Arabic. The **invoice** shows seller, order number and date, customer, lines,
subtotal, discount, service charge, VAT, delivery, total, payment method and
status, and — when the order has a fiscal document — the ETA QR, UUID, long id
and document type/status. The **packing slip** shows the delivery/pickup block,
the customer's note and lines with quantities, and **no prices**. Neither shows
staff notes. Opening either logs `customer.pii_viewed`, as the detail page does.

**Export.** `GET /api/dashboard/orders/export` takes the same query string as
the list and reads through the same query (`searchOrderRecords`), so the file
and the screen cannot disagree about which orders match. UTF-8 with a
byte-order mark, CRLF rows, streamed in keyset batches of 500. **Row cap
10,000.** Whether the cap will be hit is known before the first byte (a count
bounded at cap + 1), so a truncated export says so three ways: the file name
(`orders-<date>-first-10000-rows.csv`), an `X-Export-Truncated: true` header,
and a final notice row in English and Arabic; the list page states the cap next
to the button. Every text cell beginning with `=`, `+`, `-`, `@` (or their
full-width forms `＝ ＋ － ＠`), tab or carriage return — including behind
leading whitespace — is prefixed with an
apostrophe (so a phone exported as `+20…` reads `'+20…`: safety over
prettiness). One `data.exported` audit event per export, written before the
first byte, with the filters, the row cap and the exported field names; the
free-text search term is recorded only as "there was one", because it is
usually a customer's name or phone. Staff notes are not exported. Columns:
order number, placed at (tenant time), status, channel, fulfilment, customer
name and phone, delivery area and address, customer's note, payment method and
status, subtotal, discount, service charge, VAT, delivery fee, total, branch,
assignee.

**WhatsApp.** `customerOrderWhatsappLink(order, store)` in `src/lib/whatsapp.ts` builds a `wa.me`
click-to-chat URL through the existing `whatsappChatLink`. The stored phone is
converted to international digits by the tenant's country (EG `01…` → `201…`,
SA `05…` → `9665…`; `+`/`00` prefixes and WhatsApp `wa_id`s pass through). The
POS walk-in sentinel and unparseable numbers produce no link. The prefilled
message names the store and the order number, in the tenant's default locale.

## 10. Performance evidence

Measured 2026-12-07 on local Postgres 16.14 as the non-superuser application
role (so RLS applies), against a synthetic tenant of 300,000 orders beside a
second tenant of 100,000, inside a transaction that was rolled back. `EXPLAIN
ANALYZE` execution times:

| Query | Plan | Time |
|---|---|---|
| First page, no filters | backward scan of `orders_tenant_placed` | 0.03 ms |
| Keyset page 150,000 rows deep | index-only backward scan, row-comparison bound | 0.09 ms |
| Channel + payment status + 20-day range | `orders_tenant_placed` range, filter | 0.24 ms |
| Name search, common term | `orders_tenant_placed`, stops at 51 matches | 0.29 ms |
| Name search, one match (oldest row) / no match | reads the tenant slice | 178 ms / 106 ms |
| Bare number (order number or phone fragment) | reads the tenant slice | 67 ms |
| Pending tab, **before** `is_open` (status index present) | walks all 300,000 rows | 57–920 ms |
| Pending tab, **with** `is_open` | `orders_tenant_open_placed`, 90 rows | 0.02 ms |
| Pending count, before / with `is_open` | seq scan / partial index | 48 ms / 0.02 ms |

## 11. Out of scope

- A non-RLS search path / trigram index for name search (section 4).
- Editing after confirmation, substitutions with customer approval, partial
  fulfilment, splitting or merging orders.
- Editing a POS sale; changing the customer's name or phone; changing the
  branch or the scheduled time.
- Editing or deleting a staff note; @mentions; notifications on assignment.
- PDF generation, thermal-printer layouts, batch printing of several orders in
  one job, per-tenant invoice branding beyond name and address.
- Excel (`.xlsx`) output, scheduled exports, exporting line items.
- Sending WhatsApp messages through the Cloud API from the dashboard (this is a
  click-to-chat link only).
- Changes to the POS app, the POS API or `/dashboard/orders/history`.
