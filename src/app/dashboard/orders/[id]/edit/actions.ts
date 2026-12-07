"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireOrderEditPermission } from "../../../orders-permission";
import { domainErrorValue } from "../../../action-errors";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { editOrder, type OrderEditPatch } from "@/server/ordering/edit";
import { OrderEditConflictError, OrderValidationError } from "@/server/ordering/errors";

const MAX_LINES = 50;
const isStr = (v: unknown): v is string => typeof v === "string";
const isOptStrOrNull = (v: unknown) => v === undefined || v === null || isStr(v);

/**
 * The payload arrives from the browser, so its SHAPE is checked here before
 * anything reaches the service. The service validates the VALUES (does this
 * line belong to this order, is the quantity sane, does the area exist); this
 * only guarantees the service is handed what its types say it is.
 */
function parsePatch(raw: unknown): OrderEditPatch | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  const patch: OrderEditPatch = {};

  if (p.lines !== undefined) {
    if (!Array.isArray(p.lines) || p.lines.length > MAX_LINES) return null;
    const lines = [];
    for (const l of p.lines as Record<string, unknown>[]) {
      if (typeof l !== "object" || l === null || !isStr(l.orderItemId) || typeof l.quantity !== "number") return null;
      lines.push({ orderItemId: l.orderItemId, quantity: l.quantity });
    }
    patch.lines = lines;
  }
  if (p.addLines !== undefined) {
    if (!Array.isArray(p.addLines) || p.addLines.length > MAX_LINES) return null;
    const addLines = [];
    for (const l of p.addLines as Record<string, unknown>[]) {
      if (typeof l !== "object" || l === null || !isStr(l.productId) || typeof l.quantity !== "number") return null;
      if (l.variantId !== undefined && !isStr(l.variantId)) return null;
      const options = l.selectedOptionIds ?? [];
      if (!Array.isArray(options) || !options.every(isStr)) return null;
      // Only the fields an edit may set. Discounts and dimensions are not
      // offered by the edit screen, so they are not accepted from it either.
      addLines.push({
        productId: l.productId, quantity: l.quantity, selectedOptionIds: options as string[],
        ...(l.variantId ? { variantId: l.variantId as string } : {}),
      });
    }
    patch.addLines = addLines;
  }
  if (p.fulfillmentType !== undefined) {
    if (p.fulfillmentType !== "pickup" && p.fulfillmentType !== "delivery") return null;
    patch.fulfillmentType = p.fulfillmentType;
  }
  if (!isOptStrOrNull(p.areaId) || !isOptStrOrNull(p.addressText) || !isOptStrOrNull(p.notes)) return null;
  if (p.areaId !== undefined) patch.areaId = (p.areaId as string | null) || null;
  if (p.addressText !== undefined) patch.addressText = p.addressText as string | null;
  if (p.notes !== undefined) patch.notes = p.notes as string | null;
  if (p.expectedUpdatedAt !== undefined) {
    if (!isStr(p.expectedUpdatedAt)) return null;
    patch.expectedUpdatedAt = p.expectedUpdatedAt;
  }
  return patch;
}

/** What the service's terse validation details mean to the person editing. */
const VALIDATION_COPY: Record<string, string> = {
  "bad quantity": "a quantity must be a whole number between 1 and 9999",
  "unknown order line": "one of the items is no longer on this order — reload the page",
  "missing delivery address": "a delivery order needs an address",
  "delivery address too long": "the address is too long",
  "note too long": "the note is too long",
  "product unavailable": "product unavailable — it is not published",
  "product unavailable at branch": "product unavailable at this branch",
  "required modifier missing": "a required option was not chosen",
  "too few modifier selections": "too few options were chosen",
  "too many modifier selections": "too many options were chosen",
  "invalid modifier selection": "one of the chosen options no longer exists",
};

export async function editOrderAction(
  orderId: string, payload: OrderEditPatch,
): Promise<{ changed: boolean } | { error: string; conflict?: true }> {
  const { tenantId, user, roleKeys } = await requireOrderEditPermission();
  const patch = parsePatch(payload);
  if (!patch) return { error: "Couldn't save the changes — the form was not understood. Reload the page and try again." };
  try {
    const { changed } = await editOrder(tenantId, orderId, patch, {
      actorUserId: user.id, roleKey: roleKeys[0] ?? null, fingerprint: headersFingerprint(await headers()),
    });
    if (changed) {
      revalidatePath(`/dashboard/orders/${orderId}`);
      revalidatePath("/dashboard/orders");
    }
    return { changed };
  } catch (e) {
    // OrderValidationError's own message is written for a customer at checkout
    // ("review your cart"). A manager editing an order needs to know which
    // input was wrong.
    // Someone else changed the order since this screen loaded. The page is
    // revalidated so the form reloads with the fresh order; nothing was saved.
    if (e instanceof OrderEditConflictError) {
      revalidatePath(`/dashboard/orders/${orderId}/edit`);
      return { error: e.messageFor("en"), conflict: true };
    }
    if (e instanceof OrderValidationError) {
      return { error: `Couldn't save the changes — ${VALIDATION_COPY[e.detail] ?? e.detail}.` };
    }
    return domainErrorValue(e);
  }
}
