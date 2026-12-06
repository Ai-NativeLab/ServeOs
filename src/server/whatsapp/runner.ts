import { sql, and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getPublishedMenu } from "@/server/catalog/service";
import { getTenantById } from "@/server/tenancy/service";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { isDimensionalUom } from "@/server/catalog/uom-values";
import { DomainError } from "@/shared/errors";
import { listBranches } from "@/server/branches/service";
import { mintHandoff } from "./handoff";
import { buildTenantUrl } from "@/lib/urls";
import { lastWhatsappCart, CONVERSATION_TTL_MS } from "./reorder";
import { placeOrder } from "@/server/ordering/service";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { computeCartTotals } from "@/lib/order-totals";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { reduce, type CatalogSlice } from "./reducer";
import { whatsappConversations, whatsappOrderReceipts, type WhatsappAccount, type CartLine } from "./schema";
import type { InboundMessage } from "./payload";
import type { WhatsAppProvider } from "./provider";

/**
 * Processes one inbound message end to end.
 *
 * The conversation row is shared mutable state and a customer can double-tap, so
 * the whole read-reduce-write cycle is serialized on an advisory lock keyed
 * `tenantId:waId`. That key is deliberately NOT hashtext(tenantId) — placeOrder
 * and the audit chain already own that one. The conversation lock is always
 * taken BEFORE placeOrder acquires the tenant lock, never the reverse.
 */
export async function handleInbound(
  account: WhatsappAccount,
  msg: InboundMessage,
  provider: WhatsAppProvider,
): Promise<void> {
  const { tenantId } = account;

  const outbound = await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${tenantId}:${msg.waId}`})::bigint)`);

    let [conv] = await tx.select().from(whatsappConversations)
      .where(and(eq(whatsappConversations.tenantId, tenantId), eq(whatsappConversations.waId, msg.waId)))
      .limit(1);

    if (!conv) {
      [conv] = await tx.insert(whatsappConversations)
        .values({ tenantId, waId: msg.waId, state: "idle", cart: [], profileName: msg.profileName })
        .returning();
    }

    // Drop a message older than the one we last processed: retries are
    // independent, so delivery order is not guaranteed.
    if (conv.lastInboundAt && msg.timestamp * 1000 < conv.lastInboundAt.getTime()) return [];

    // Never resume a cart blind: prices move, items get unpublished, branches
    // close. Past the TTL the conversation restarts.
    const stale = conv.updatedAt.getTime() < Date.now() - CONVERSATION_TTL_MS;
    if (stale && conv.state !== "idle") {
      conv = { ...conv, state: "idle", cart: [], branchId: null, customerName: null };
    }

    const branches = (await listBranches(tenantId)).map((b) => ({ id: b.id, name: b.name }));
    const tenant = await getTenantById(tenantId);
    const catalog = await loadCatalogSlice(tenantId, conv.branchId, tenant?.vertical ?? "restaurant");
    // Only idle offers "same as last time" — no reason to pay for the query mid-order.
    const lastCart = conv.state === "idle" ? await lastWhatsappCart(tenantId, msg.waId) : null;

    const out = reduce({
      state: conv.state,
      stateVersion: conv.stateVersion,
      cart: conv.cart,
      inbound: msg.event,
      catalog,
      branches,
      branchId: conv.branchId,
      profileName: msg.profileName ?? conv.profileName,
      customerName: conv.customerName,
      lastCart,
    });

    // Effects run before the state write so a failure rolls the whole turn back.
    let placed = false;
    let refused = false;
    for (const effect of out.effects) {
      if (effect.kind === "placeOrder") {
        const cart = out.nextCart.length ? out.nextCart : conv.cart;
        const name = out.nextCustomerName ?? conv.customerName;
        const result = await runPlaceOrder(tx, account, conv.id, msg, catalog, cart, conv.branchId, name);
        if (result.kind === "placed") {
          placed = true;
          out.outbound.push({
            kind: "text",
            body: `Thanks ${name}! Order #${result.orderNumber} is placed — we'll message you here as it moves along.`,
          });
        } else if (result.kind === "refused") {
          // #150: a refusal used to escape as a 500. Meta's retry then deduped
          // into silence and the conversation sat in `confirm` for good. Say
          // why, and hand the basket to the storefront, which can do everything
          // the chat cannot (prescriptions, measurements, an account).
          refused = true;
          let link = "";
          if (tenant) {
            const token = await mintHandoff(tenantId, msg.waId, conv.branchId, cart);
            link = `\n\nYou can finish it here:\n${buildTenantUrl(tenant.slug, `/?handoff=${token}`)}`;
          }
          out.outbound.push({
            kind: "text",
            body: `Sorry — we couldn't place your order. ${result.reason}${link}\n\nReply "menu" to start a new one.`,
          });
        } else {
          // A replayed confirm tap: the first delivery already placed it.
          placed = true;
        }
      }
      if (effect.kind === "mintHandoff") {
        // A vanished tenant can't host a handoff — pushing a blank link would
        // be worse than staying silent (nit from the #175 review).
        if (!tenant) continue;
        const cart = out.nextCart.length ? out.nextCart : conv.cart;
        const token = await mintHandoff(tenantId, msg.waId, out.nextBranchId ?? conv.branchId, cart);
        const url = buildTenantUrl(tenant.slug, `/?handoff=${token}`);
        out.outbound.push({ kind: "text", body: `Finish your order here:\n${url}` });
      }
    }

    const [updated] = await tx.update(whatsappConversations)
      .set({
        // A refused order goes back to idle with an empty basket: the basket
        // now lives in the handoff link, and `idle` accepts any next message.
        state: placed ? "placed" : refused ? "idle" : out.nextState,
        stateVersion: conv.stateVersion + 1,
        cart: placed || refused ? [] : out.nextCart,
        branchId: out.nextBranchId,
        customerName: out.nextCustomerName,
        profileName: msg.profileName ?? conv.profileName,
        pendingProductId: out.pendingProductId,
        lastInboundAt: new Date(msg.timestamp * 1000),
        updatedAt: new Date(),
      })
      // Optimistic guard, the same discipline transitionStatus uses.
      .where(and(eq(whatsappConversations.id, conv.id), eq(whatsappConversations.stateVersion, conv.stateVersion)))
      .returning({ id: whatsappConversations.id });
    if (!updated) return [];

    return out.outbound;
  });

  for (const m of outbound) {
    await provider.send(account, msg.waId, m);
  }
}

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

type PlaceOutcome =
  | { kind: "placed"; orderNumber: number }
  /** Meta redelivered a confirm tap whose order already exists. */
  | { kind: "replay" }
  | { kind: "refused"; reason: string };

async function runPlaceOrder(
  tx: Tx, account: WhatsappAccount, conversationId: string,
  msg: InboundMessage, catalog: CatalogSlice, cart: CartLine[],
  branchId: string | null, customerName: string | null,
): Promise<PlaceOutcome> {
  if (!branchId || !customerName || cart.length === 0) {
    return { kind: "refused", reason: "Your basket was empty or missing a pickup branch." };
  }

  // Reserve the receipt BEFORE placing — a Meta retry must not create a second
  // real order. Same ordering as record-sale.ts.
  const reserved = await tx.insert(whatsappOrderReceipts)
    .values({ tenantId: account.tenantId, conversationId, confirmMessageId: msg.providerMessageId })
    .onConflictDoNothing({ target: [whatsappOrderReceipts.conversationId, whatsappOrderReceipts.confirmMessageId] })
    .returning({ id: whatsappOrderReceipts.id });
  if (reserved.length === 0) return { kind: "replay" };

  // Re-price from the catalog now, and hand placeOrder the number we are about
  // to show, so it can refuse rather than quietly charge something else. A cart
  // line holds ids only — the price comes fresh from the published menu.
  const pricing = await getCheckoutPricing(account.tenantId);
  const priced = cart.map((l) => {
    const variant = l.variantId ? catalog.variants.find((v) => v.id === l.variantId) : undefined;
    const product = catalog.products.find((p) => p.id === l.productId);
    return { unitPrice: variant?.price ?? product?.price ?? 0, quantity: l.quantity };
  });
  const totals = computeCartTotals(pricing, priced, 0);

  const lines = cart.map((l) => ({
    productId: l.productId, variantId: l.variantId, quantity: l.quantity, selectedOptionIds: [] as string[],
  }));

  let result: Awaited<ReturnType<typeof placeOrder>>;
  try {
    result = await placeOrder(account.tenantId, {
      branchId,
      fulfillmentType: "pickup",
      customerName,
      customerPhone: `+${msg.waId}`,
      channel: "whatsapp",
      lines,
      expectedTotal: totals.total,
      audit: { fingerprint: emptyFingerprint(), actorType: "customer" },
    });
  } catch (e) {
    // placeOrder runs on its OWN transaction, so its refusal leaves this turn's
    // tx healthy: release the reservation and report instead of rethrowing.
    // Only its refusals are caught here — a failure of this tx's own statements
    // still propagates and rolls the turn back.
    await tx.delete(whatsappOrderReceipts).where(eq(whatsappOrderReceipts.id, reserved[0].id));
    if (!(e instanceof DomainError)) console.error("whatsapp: placeOrder refused a confirmed basket", e);
    return {
      kind: "refused",
      reason: e instanceof DomainError ? e.messageFor("en") : "Something changed while you were ordering.",
    };
  }

  await tx.update(whatsappOrderReceipts)
    .set({ orderId: result.orderId })
    .where(eq(whatsappOrderReceipts.id, reserved[0].id));

  await recordAuditEvent(
    { tenantId: account.tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
    {
      action: "whatsapp.order_placed",
      entityType: "order",
      entityId: result.orderId,
      summary: `WhatsApp order #${result.orderNumber} for ${customerName}`,
      metadata: { waId: msg.waId, orderNumber: result.orderNumber },
      actorType: "customer",
    },
    tx,
  );
  return { kind: "placed", orderNumber: result.orderNumber };
}

/**
 * Flattens PublishedMenu (src/server/catalog/schema.ts:103) into the shape the
 * reducer consumes. PublishedMenu nests products INSIDE categories, so products
 * and variants are flatMapped out and the category id is carried down.
 *
 * Out-of-stock products are dropped rather than shown and then rejected by
 * placeOrder at the last step.
 */
async function loadCatalogSlice(tenantId: string, branchId: string | null, vertical: string): Promise<CatalogSlice> {
  const menu = await getPublishedMenu(tenantId, branchId ?? undefined);
  const caps = getCapabilities(vertical as VerticalId);
  return {
    categories: menu.categories.map((c) => ({ id: c.id, name: c.nameEn })),
    products: menu.categories.flatMap((c) =>
      c.products
        .filter((p) => p.inStock)
        .map((p) => ({
          id: p.id,
          categoryId: c.id,
          name: p.nameEn,
          price: p.effectivePrice,
          hasVariants: p.variants.length > 0,
          // The column is `required`, not `isRequired` (catalog/schema.ts).
          hasRequiredModifiers: p.modifierGroups.some((g) => g.required),
          // The same two conditions placeOrder refuses on (#150) — mirrored
          // exactly, so the chat neither offers a dead end nor turns away a
          // sale the server would accept.
          requiresPrescription: Boolean(p.requiresPrescription && caps.pharmacistReview),
          dimensional: Boolean(p.unitOfMeasure && isDimensionalUom(p.unitOfMeasure)),
        })),
    ),
    variants: menu.categories.flatMap((c) =>
      c.products.flatMap((p) =>
        p.variants
          .filter((v) => v.inStock)
          .map((v) => ({ id: v.id, productId: p.id, name: v.nameEn, price: v.price })),
      ),
    ),
  };
}
