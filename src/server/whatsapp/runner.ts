import { sql, and, eq, or, isNull } from "drizzle-orm";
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
import { orders } from "@/server/ordering/schema";
import { applyOptOutKeyword } from "./opt-out";
import { isCredentialFailure, markNeedsReconnect } from "./account-health";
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

    // One conversation per NUMBER: a customer can message two numbers of the
    // same store, and each reply must leave from the one they wrote to. A row
    // from before conversations recorded their number is adopted by this one.
    let [conv] = await tx.select().from(whatsappConversations)
      .where(and(
        eq(whatsappConversations.tenantId, tenantId), eq(whatsappConversations.waId, msg.waId),
        or(eq(whatsappConversations.accountId, account.id), isNull(whatsappConversations.accountId)),
      ))
      .orderBy(sql`${whatsappConversations.accountId} IS NULL`)
      .limit(1);

    if (!conv) {
      [conv] = await tx.insert(whatsappConversations)
        .values({ tenantId, accountId: account.id, waId: msg.waId, state: "idle", cart: [], profileName: msg.profileName })
        .returning();
    }

    // Drop a message older than the one we last processed: retries are
    // independent, so delivery order is not guaranteed.
    if (conv.lastInboundAt && msg.timestamp * 1000 < conv.lastInboundAt.getTime()) return [];

    // "stop" / "start" (opt-out.ts) are the customer's switch for proactive
    // messages. A stop also clears any order in progress and ends the turn.
    const keyword = msg.event.kind === "text"
      ? await applyOptOutKeyword(tx, tenantId, msg.waId, msg.event.text)
      : null;
    if (keyword?.kind === "stopped") {
      await tx.update(whatsappConversations)
        .set({
          accountId: account.id, state: "idle", cart: [], branchId: null, customerName: null,
          pendingProductId: null, stateVersion: conv.stateVersion + 1,
          lastInboundAt: new Date(msg.timestamp * 1000), updatedAt: new Date(),
        })
        .where(eq(whatsappConversations.id, conv.id));
      return keyword.reply ? [{ kind: "text" as const, body: keyword.reply }] : [];
    }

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

    if (keyword?.kind === "resumed" && keyword.reply) out.outbound.unshift({ kind: "text", body: keyword.reply });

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
        accountId: account.id,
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

  try {
    for (const m of outbound) {
      await provider.send(account, msg.waId, m);
    }
  } catch (e) {
    // The turn is already committed. If the NUMBER'S credential is what failed,
    // rethrowing would only make Meta redeliver into the same wall for a week:
    // flag the number for reconnecting (which alerts the owner once) instead.
    if (!isCredentialFailure(e)) throw e;
    await markNeedsReconnect(account, e);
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

  let result: { orderId: string; orderNumber: number };
  // Set from INSIDE placeOrder's transaction, as its last statement: once this
  // is set the order is written, and only its commit is still to come.
  const written: { order: { orderId: string; orderNumber: number } | null } = { order: null };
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
      onPlaced: async (_placeTx, placed) => { written.order = { orderId: placed.orderId, orderNumber: placed.orderNumber }; },
    });
  } catch (e) {
    // placeOrder runs on its OWN transaction and does more after it commits
    // (usage metering, a realtime broadcast). A throw from THAT part is not a
    // refusal: the order exists, and telling the customer it failed would have
    // them order twice. So ask the database, which is the only authority.
    const committed = written.order;
    const exists = committed !== null
      && (await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, committed.orderId)).limit(1)).length > 0;
    if (committed && exists) {
      console.error("whatsapp: placeOrder failed after committing the order; treating it as placed", e);
      result = committed;
    } else {
      // A real refusal. It leaves this turn's tx healthy (it was another
      // transaction), so release the reservation and report instead of
      // rethrowing. A failure of this tx's own statements still propagates.
      await tx.delete(whatsappOrderReceipts).where(eq(whatsappOrderReceipts.id, reserved[0].id));
      if (!(e instanceof DomainError)) console.error("whatsapp: placeOrder refused a confirmed basket", e);
      return {
        kind: "refused",
        reason: e instanceof DomainError ? e.messageFor("en") : "Something changed while you were ordering.",
      };
    }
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
