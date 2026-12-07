# Order Operations (G7) Implementation Plan

**Goal:** Deliver issue #227: server-side order search and filters, bulk status
change, staff notes, assignment, pre-confirmation editing, invoice and packing
slip printing, CSV export and a WhatsApp link on the merchant dashboard.

**Spec:** `docs/moai/specs/2026-12-07-order-operations-design.md` — read it
first; this plan does not repeat its decisions.

**Branch / worktree:** `feat/227-order-operations` in
`.claude/worktrees/order-operations`. Test database `serveos_test_orderops`.

**Method:** test-first, one vertical slice at a time (service test → service →
action/page), one commit per numbered item. Targeted `npx vitest run <files>`
while iterating; the full suite once at the end.

## File map

| File | Action | Responsibility |
|---|---|---|
| `src/server/rbac/permissions.ts` | modify | `orders:edit`, `orders:export` |
| `src/server/ordering/schema.ts` | modify | `assigned_user_id`, `assigned_at`, `order_notes`, `order_edit_events`, new indexes |
| `drizzle/0056_*.sql` | generate + hand-append RLS | one migration for the whole package |
| `src/server/ordering/search.ts` | new | filter parsing, `searchOrders`, keyset cursor |
| `src/server/ordering/bulk.ts` | new | `bulkTransitionStatus` |
| `src/server/ordering/notes.ts` | new | `addOrderNote`, `listOrderNotes`, note counts |
| `src/server/ordering/assignment.ts` | new | `assignOrder`, `listAssignableStaff` |
| `src/server/ordering/line-resolution.ts`, `money.ts` | new (extracted) | the one live-catalog line resolver, shared by `placeOrder` and `editOrder`; `money` moved out so the resolver does not import the service back |
| `src/server/ordering/edit-summary.ts` | new | one line per change, for the order's History |
| `src/server/ordering/edit.ts` | new | `editOrder`, `getOrderEditability`, edit history |
| `src/server/ordering/export.ts` | new | CSV cells, formula guard, row stream |
| `src/server/ordering/errors.ts`, `index.ts` | modify | new domain errors, barrel |
| `src/server/audit/read-events.ts`, `coverage.ts` | modify | `recordOrdersExport`; list the new service files |
| `src/lib/whatsapp.ts` | modify | `toWhatsappNumber`, `customerWhatsappLink` |
| `src/app/dashboard/orders-permission.ts` | modify | `requireOrderEditPermission`, export route resolver |
| `src/app/dashboard/orders/page.tsx`, `OrdersTable.tsx`, `OrderFilters.tsx`, `BulkActions.tsx`, `actions.ts` | modify / new | list, filters, selection, bulk bar |
| `src/app/dashboard/orders/[id]/page.tsx`, `actions.ts`, `OrderNotes.tsx`, `AssigneeForm.tsx` | modify / new | notes, assignee, links, edit history |
| `src/app/dashboard/orders/[id]/edit/*` | new | edit form + action |
| `src/app/dashboard/orders/[id]/print/*` | new | invoice, packing slip, print copy |
| `src/app/api/dashboard/orders/export/route.ts` | new | streamed CSV |
| `docs/flows/state-machines.md`, `docs/getting-started/codebase-conventions.md` | modify | editable-status table, module note |
| `tests/e2e/order-operations.spec.ts` | new | list search, note, print, export |

## Tasks

### Task 0 — Docs (this commit)
- [x] Spec and plan committed.

### Task 1 — Search, filters, pagination
- [x] Migrations 0056 + 0057 (0057 builds the `orders` indexes CONCURRENTLY — #227 review; all schema for the package: columns, two tables, indexes,
      RLS blocks hand-appended per `drizzle/0019_*.sql`); `db:migrate:test`,
      `db:check:test`.
- [x] RLS isolation tests for `order_notes` and `order_edit_events`.
- [x] `search.test.ts`, one behaviour at a time: beyond the newest 100; by
      name / phone / order number; each filter; date range by tenant day;
      keyset pages do not overlap or skip; tenant isolation; LIKE wildcards
      are literal; unknown enum values are dropped.
- [x] List page: GET-form filters, tabs as links, older/newer navigation,
      realtime refresh.

### Task 2 — Bulk status change
- [x] `bulk.test.ts`: all succeed; a refusal does not stop the rest and is
      reported with code and message; each success wrote its own status event
      and audit event; cancel restocks each order; unknown id is a refusal;
      over the cap is refused; duplicates collapse.
- [x] `bulkTransitionAction` + selection and result dialog in the list.

### Task 3 — Staff notes
- [x] `notes.test.ts`: add / list with author and time; validation; audit
      event without the body; unknown order; never present in
      `getOrderByToken`, the receipt DTO or the customer page payload.
- [x] Notes card on the detail page; note count on the list.

### Task 4 — Assignment
- [x] `assignment.test.ts`: assign, reassign, unassign; no-op writes nothing;
      other-tenant / inactive / role-less user refused; audit events; filter by
      assignee and `unassigned`.
- [x] Assignee control on the detail page; column and filter on the list.

### Task 5 — Editing
- [x] Extract `line-resolution.ts` from `placeOrder` with no behaviour change
      (existing `place-order.test.ts` stays green untouched).
- [x] `edit.test.ts`, in this order: quantity change recomputes totals through
      `order-totals`; remove a line; add a line; stock ledger after each;
      cancel-after-edit restocks exactly what is still deducted; fulfilment
      and area changes move the fee; address/note edits move no money;
      before/after event row; audit event; every refusal in spec section 8;
      no-op edit writes nothing.
- [x] `orders:edit` permission + role tests; edit page and action.

### Task 6 — Print
- [x] `print-copy` + view-model tests (packing slip has no prices; invoice
      carries fiscal identifiers when present; no staff notes; Arabic is RTL).
- [x] Two pages + print stylesheet; links on the detail page and list rows.

### Task 7 — Export
- [x] `export.test.ts`: BOM; CRLF; quoting; formula guard on each trigger
      character; row cap and notice row; filters respected; tenant isolation.
- [x] Route handler: `orders:export` gate (401 / 403), `data.exported` audit
      event, streamed body, headers.

### Task 8 — WhatsApp link
- [x] `whatsapp.test.ts`: EG and SA local forms, `+`, `00`, wa_id, walk-in
      sentinel, garbage; message names store and order in the tenant locale.
- [x] Link on list rows and the detail page.

### Task 9 — Verification and docs
- [x] `npx tsc --noEmit`, `npx eslint <touched paths>`, `npm run db:check:test`.
- [x] Full `npm run test` once.
- [x] `npm run pos:typecheck` and `npm run pos:test` (the POS imports
      `src/lib/*`; `src/lib/whatsapp.ts` is touched).
- [x] Playwright for the new flows if the suite can run here; if not, say why.
- [x] Update `docs/flows/state-machines.md` with the editable-status table.
- [x] Record measured search timings (spec §10).
- [x] Detail page: edit link and one merged History (`orderHistory`,
      `edit-summary.test.ts`).
- [x] Push `feat/227-order-operations`. No PR, no merge.

## If time runs out

Finish and verify whole items in order; push; report exactly which numbered
items remain. No item is left half-wired behind a visible button.

## Verification log

Run 2026-12-07 against `serveos_test_orderops` (local Postgres).

- `npm run db:check:test`: 57/57 migrations applied; `npm run db:generate`:
  "No schema changes, nothing to migrate".
- `npx tsc --noEmit`: no errors. `npx eslint` over every touched `.ts`/`.tsx`: clean.
- Targeted Vitest over the G7 files: 43 files, 440 tests passed.
- Full `npm run test`: 241 files, 2174 tests passed (719 s).
- `npm run pos:typecheck`: clean. `npm run pos:test`: 17 files, 223 tests passed.
- Playwright (after `npm run db:seed` into the same test DB, `--workers=1`):
  `order-operations.spec.ts` 6/6, `dashboard.spec.ts` 4/4,
  `responsive.spec.ts` 5/5.
