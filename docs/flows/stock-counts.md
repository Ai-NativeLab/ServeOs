# Stock counts

How a physical count is taken, what it posts, and how the result reaches the lots. The code is in
`src/server/inventory/service.ts` (count section) and `read.ts`; the screens are under
`src/app/dashboard/inventory/counts/`; the API is `/api/inventory/counts` ([inventory API](../api/inventory-api.md)).

## The rule the design rests on

**The variance shown is the variance posted.** A count line stores the system quantity it is measured
against (`stock_count_lines.system_qty`). The sheet shows that stored figure, and completion posts
`counted_qty − system_qty`. Nothing is re-read from the ledger at save or at completion.

## Lifecycle

| Step | What happens |
|---|---|
| Start | One row in `stock_counts` (`open`) and one line per **active** item, each with `system_qty` = the ledger's on-hand at the location at that moment (`snapshot_at`). |
| Count | A line's `counted_qty` is set; `variance_qty = counted_qty − system_qty`. Nothing moves in stock. |
| Complete | Each counted line's variance is posted as `count` ledger rows, the count becomes `committed`, and lines nobody counted are deleted so the closed count is a record of what was counted. |
| Cancel | The count becomes `cancelled`. **Nothing is posted.** Counted lines are kept as a record. |

A location has **one open count** (partial unique index `stock_counts_one_open_per_location`). Starting a
count where one is open returns that count, from the dashboard and from the API (which answers `200` with
`resumed: true` rather than `201`).

An item created after the count started is not on the sheet until it is added ("Add them to the count"),
and is snapshotted when it is added.

## Stock that moves during a count

Sales, receipts, transfers and adjustments keep happening while someone counts. For every line the sheet
shows the **net movement since the snapshot** (`live on-hand − system_qty`).

Posting `counted − system_qty` is correct when the shelf was counted **before** the stock moved, and wrong
when it was counted **after**. Only the person counting knows which. So a counted line with movement is
flagged, and the count cannot be completed until each flagged line is one of:

- **Recounted.** The line's snapshot is retaken at that moment and its counted figure cleared. The next
  figure entered is measured against the new snapshot.
- **Acknowledged.** The person confirms the movement happened after they counted. The acknowledgement
  records the movement figure it was given for; if stock moves again, the line is flagged again.

Worked example: system 10, counted 10, then 3 are sold.

| Choice | Posted | Ledger after | Right when |
|---|---|---|---|
| Acknowledge −3 | 10 − 10 = 0 | 7 | the 10 were counted before the sale |
| Recount, count 7 | 7 − 7 = 0 | 7 | the shelf is counted again after the sale |
| Recount, count 6 | 6 − 7 = −1 | 6 | one is really missing |

## Two people on one count

- Every change to a count locks the count row, so saves, recounts, completion and cancellation run one at
  a time per count. Two people completing the same count post it once; the second is told it is already
  completed.
- The sheet sends only the lines its user changed, each with the line `version` it was typed against. If
  someone else has saved that line since, the whole save is refused and their figures are shown.
- Completing first shows a summary of the whole count and posts only the revision that was reviewed
  (`stock_counts.revision`): a line saved by anyone in between refuses the completion.

## A long sheet

The sheet is one line per item, so it is paged (50 lines) and searchable by name or SKU; the search
exists because a paged sheet cannot be searched with the browser's own find. Filters show the lines not
yet counted and the lines needing review. Counts, totals and the completion summary are always for the
whole count, not the page on screen. Unsaved figures are saved before the page changes.

Saving and completing send a fixed number of statements however many lines the count has: lines are
written in batches, a shortage's lot draws are planned in memory and applied in one guarded update, and
completion remains a single transaction.

## Quantities

Counts are entered in the item's base unit. An item held in `each` takes whole numbers; any other unit
takes up to three decimals, the ledger's scale. A finer figure is refused, not rounded. The maximum is
1,000,000,000 base units. The same check (`src/lib/count-qty.ts`) runs in the sheet and in the service.

## How a variance is applied to lots

On-hand is the ledger; lots are the FIFO and expiry cache that sales draw from. A count keeps the two in
step, but a count is per item, not per lot, so it has to assume which lots a variance belongs to.

**Shortage** (counted below the system figure). The missing quantity is drawn from the item's lots at the
location, earliest first:

- perishable items (`is_perishable`): soonest expiry first, undated lots last, then oldest received;
- other items: oldest received first.

**Expired lots are included, and for a perishable item they are drawn first.** A shortage is stock that is
not on the shelf, and the oldest stock is the stock assumed to have gone. The consequence: if the shelf is
short because fresh stock was lost while expired stock is still sitting there, the system will show the
fresh lots as intact. Writing expired stock off is a separate, explicit waste adjustment
(`POST /api/inventory/adjustments` with `type: "waste"`); do that before counting if expired stock is
being cleared. If the lots hold less than the shortage, the remainder is posted against no lot, so
on-hand still lands on the counted figure.

**Surplus** (counted above the system figure). A new lot is created with lot code `COUNT-SURPLUS`, the
item's default unit cost, received now, and **no expiry date** — the system cannot know which delivery the
extra stock came from. For a perishable item that lot never expires in the system and is sold last
(undated lots sort after dated ones). Check the date on the shelf; if the surplus is expired, write it off
as waste.

### Decision: this behaviour was reviewed and kept

A review of the count screen (#261) asked whether drawing shortages from expired lots, and creating an
undated surplus lot, is wrong for expired stock. Neither was changed:

- Drawing expired lots first is the same order `adjustStock` and `transferStock` draw in (both include
  expired lots). Skipping expired lots would instead leave expired stock on the books that the count has
  just found is not there.
- There is no correct expiry to invent for a surplus. Copying a neighbouring lot's date would present a
  guess as a fact.

The assumption is stated on the count sheet ("How counting works") so the person counting can act on it.

### Known limit

When on-hand is negative (a kitchen item oversold with `allowNegativeStock`), a surplus lot is created for
the full variance, which is more than the counted quantity. The ledger is right; the lot cache, and the
sellable figure mirrored from it, is high by the amount on-hand was below zero. This predates the count
screen and applies to `adjustStock` as well.

## Audit events

| Action | When |
|---|---|
| `inventory.count.saved` | lines were recorded, cleared, recounted or acknowledged, including figures sent with `POST /api/inventory/counts` itself (not for a save that changed nothing) |
| `inventory.count.items_added` | new items were added to an open count |
| `inventory.count.commit` | the count was completed |
| `inventory.count.cancelled` | the count was cancelled |

## Migration `0056_stock_count_integrity`

Adds the columns above and the one-open-count index. Before building the index it repairs existing data,
tenant by tenant (the tables are under FORCE row-level security): lines naming another tenant's item are
deleted, and where a location holds several open counts the one with the most counted lines (then the
most recently started) stays open and the others are cancelled. Cancelling posts nothing. No audit event
is written for those cancellations, because the audit trail is hash-chained by the application.
