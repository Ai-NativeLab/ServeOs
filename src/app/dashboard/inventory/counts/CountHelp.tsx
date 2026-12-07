/**
 * How a count behaves, in the operator's terms. Kept on the sheet itself: the
 * rules below decide what gets posted to the stock ledger, and the moment
 * someone needs them is the moment they are looking at a flagged line.
 * The same rules are written up in docs/flows/stock-counts.md.
 */
export function CountHelp() {
  return (
    <details className="mt-6 rounded-md border p-4 text-sm">
      <summary className="cursor-pointer font-medium">How counting works</summary>
      <div className="mt-3 space-y-3 text-muted-foreground">
        <p>
          <span className="font-medium text-foreground">System figure.</span> When a count starts, the quantity the
          system holds for every item at this location is recorded. That recorded figure is what the sheet shows and
          what your count is compared with; it does not change while you count. Completing posts exactly the variance
          shown: counted minus the system figure.
        </p>
        <p>
          <span className="font-medium text-foreground">Stock that moves during the count.</span>{" "} Sales, deliveries
          and transfers after the figure was recorded appear under &quot;Moved since&quot;. If you counted the shelf
          before the stock moved, tick Acknowledge: the variance you see is still right. If you counted after it moved,
          or are not sure, press Recount: the system figure is taken again at that moment and you count the item
          again. A count cannot be completed while a counted item has movement that is neither acknowledged nor
          recounted.
        </p>
        <p>
          <span className="font-medium text-foreground">Quantities.</span> Enter each count in the unit shown. Items
          held in whole units take whole numbers; weighed and measured items take up to three decimal places. Leave an
          item empty if you did not count it: it is not adjusted.
        </p>
        <p>
          <span className="font-medium text-foreground">Lots and expiry.</span>{" "} A shortage is taken from the earliest
          lots first (for perishable items the soonest expiry first, so expired lots are written down before fresh
          ones). A surplus is added as a new lot marked COUNT-SURPLUS at the item&apos;s default cost, with no expiry
          date, because the system cannot know which delivery the extra stock came from. If surplus stock is
          perishable, check its date on the shelf.
        </p>
        <p>
          <span className="font-medium text-foreground">Cancelling.</span> Cancel count closes the count without
          posting anything. Use it for a count started on the wrong location.
        </p>
      </div>
    </details>
  );
}
