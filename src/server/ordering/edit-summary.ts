import type { OrderEditSnapshot } from "./schema";

/**
 * One line per thing an edit changed, for the order's History. Pure and
 * client-safe. It says THAT the address or the note changed, not what it says:
 * History sits on a screen people glance at, and the values are one click away
 * on the order itself.
 */
export function describeOrderEdit(changes: { before: OrderEditSnapshot; after: OrderEditSnapshot }): string[] {
  const { before, after } = changes;
  const out: string[] = [];
  const was = new Map(before.items.map((i) => [i.id, i]));
  const is = new Map(after.items.map((i) => [i.id, i]));
  for (const b of before.items) {
    const a = is.get(b.id);
    if (!a) out.push(`Removed ${b.quantity} × ${b.nameEn}`);
    else if (a.quantity !== b.quantity) out.push(`${b.nameEn}: ${b.quantity} → ${a.quantity}`);
  }
  for (const a of after.items) if (!was.has(a.id)) out.push(`Added ${a.quantity} × ${a.nameEn}`);
  // Quantity changes first, then additions, then removals — the order a
  // person would say it in.
  const rank = (s: string) => (s.startsWith("Added") ? 1 : s.startsWith("Removed") ? 2 : 0);
  out.sort((x, y) => rank(x) - rank(y));

  const label = (t: OrderEditSnapshot["fulfillmentType"]) => (t === "delivery" ? "Delivery" : "Pickup");
  if (before.fulfillmentType !== after.fulfillmentType) out.push(`${label(before.fulfillmentType)} → ${label(after.fulfillmentType)}`);
  if (before.deliveryAreaId !== after.deliveryAreaId && after.deliveryAreaName) out.push(`Delivery area: ${after.deliveryAreaName}`);
  if (before.deliveryAddressText !== after.deliveryAddressText && after.deliveryAddressText) out.push("Delivery address changed");
  if (before.notes !== after.notes) out.push("Customer note changed");
  if (before.total !== after.total) out.push(`Total ${before.total} → ${after.total}`);
  return out;
}
