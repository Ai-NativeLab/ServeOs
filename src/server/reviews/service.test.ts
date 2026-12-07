import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { placeOrder } from "@/server/ordering/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { updateProduct, getPublishedMenu } from "@/server/catalog/service";
import { seedCatalogTenant, seedProduct } from "@/server/catalog/test-fixtures";
import { getCatalogVersion } from "@/server/catalog/version";
import { refunds, refundLines } from "@/server/pos/refund-schema";
import { productReviews } from "./schema";
import { ReviewNotFoundError } from "./errors";
import {
  getReviewableOrder, submitReview, listReviewsForModeration, approveReview, hideReview, replyToReview,
  listApprovedReviews, sanitizeReviewText, firstNameOf, publicReviewerName,
} from "./service";

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

const origin = { ip: "203.0.113.9", userAgent: "vitest" };

/** A refund against the order, written as issueRefund writes it: itemised lines, or headerless with the order marked refunded. */
async function refund(ctx: { tenantId: string; userId: string; branch: { id: string } }, orderId: string, lines: Array<{ orderItemId: string; quantity: number }>) {
  await withTenant(ctx.tenantId, async (tx) => {
    const [r] = await tx.insert(refunds).values({
      tenantId: ctx.tenantId, orderId, branchId: ctx.branch.id, kind: lines.length ? "partial" : "full", reasonCode: "other",
      totalAmount: "1", byUserId: ctx.userId, clientRefundId: `r-${Math.random()}`,
    }).returning();
    if (lines.length) {
      await tx.insert(refundLines).values(lines.map((l) => ({ tenantId: ctx.tenantId, refundId: r.id, orderItemId: l.orderItemId, quantity: l.quantity, amount: "1" })));
    } else {
      await tx.update(orders).set({ paymentStatus: "refunded" }).where(eq(orders.id, orderId));
    }
  });
}

async function boughtAndCompleted(status: "completed" | "ready" = "completed", customerName = "  Mona   El-Sayed ") {
  const ctx = await seedCatalogTenant();
  const branch = await createBranch(ctx.tenantId, { name: "Main" });
  await updateBranchOrdering(ctx.tenantId, branch.id, { acceptingOrders: true, openingHours: [] });
  const tea = await seedProduct(ctx.tenantId, ctx.category.id, { nameEn: "Tea", nameAr: "شاي" });
  const cake = await seedProduct(ctx.tenantId, ctx.category.id, { nameEn: "Cake", nameAr: "كيك" });
  await updateProduct(ctx.tenantId, tea.id, { isPublished: true });
  await updateProduct(ctx.tenantId, cake.id, { isPublished: true });
  const placed = await placeOrder(ctx.tenantId, {
    branchId: branch.id, fulfillmentType: "pickup", customerName, customerPhone: "01012345678",
    lines: [{ productId: tea.id, quantity: 1, selectedOptionIds: [] }, { productId: cake.id, quantity: 2, selectedOptionIds: [] }],
  });
  await withTenant(ctx.tenantId, (tx) => tx.update(orders).set({ status }).where(eq(orders.id, placed.orderId)));
  const lines = await withTenant(ctx.tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, placed.orderId)));
  const teaLine = lines.find((l) => l.productId === tea.id)!;
  const cakeLine = lines.find((l) => l.productId === cake.id)!;
  return { ...ctx, branch, tea, cake, placed, token: placed.statusToken, teaLine, cakeLine };
}

describe("review text", () => {
  it("strips HTML and control characters and collapses whitespace", () => {
    expect(sanitizeReviewText("<b>Great</b> <script>alert(1)</script>tea\u0000!!", 1000)).toBe("Great alert(1)tea!!");
    expect(sanitizeReviewText("  a \n\n\n\n b  ", 1000)).toBe("a\n\nb");
    expect(sanitizeReviewText("x".repeat(1200), 1000)).toHaveLength(1000);
    expect(sanitizeReviewText("<img src=x onerror=alert(1)>", 1000)).toBe("");
  });

  it("keeps the first name only", () => {
    expect(firstNameOf("  Mona   El-Sayed ")).toBe("Mona");
    expect(firstNameOf("أحمد علي")).toBe("أحمد");
    expect(firstNameOf("   ")).toBe("");
  });
});

describe("reviews — who can review", () => {
  it("lists a completed order's lines as reviewable", async () => {
    const { tenantId, token, teaLine } = await boughtAndCompleted();
    const r = await getReviewableOrder(tenantId, token);
    expect(r?.completed).toBe(true);
    expect(r?.lines.find((l) => l.orderItemId === teaLine.id)).toMatchObject({ review: null });
  });

  it("refuses an order that is not completed", async () => {
    const { tenantId, token, teaLine } = await boughtAndCompleted("ready");
    expect(await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating: 5 }, origin))
      .toEqual({ ok: false, code: "not_completed" });
  });

  it("refuses a line that is not on the order the token names", async () => {
    const a = await boughtAndCompleted();
    const b = await boughtAndCompleted();
    expect(await submitReview(a.tenantId, { statusToken: a.token, orderItemId: b.teaLine.id, rating: 5 }, origin))
      .toEqual({ ok: false, code: "not_found" });
    expect(await submitReview(a.tenantId, { statusToken: "nope", orderItemId: a.teaLine.id, rating: 5 }, origin))
      .toEqual({ ok: false, code: "not_found" });
  });

  it("accepts one review per order line, pending, with the first name only, and audits it", async () => {
    const { tenantId, token, teaLine, cakeLine, tea } = await boughtAndCompleted();
    const res = await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating: 4, body: "<i>Lovely</i> tea" }, origin);
    expect(res).toEqual({ ok: true });
    expect(await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating: 1 }, origin))
      .toEqual({ ok: false, code: "already_reviewed" });
    expect(await submitReview(tenantId, { statusToken: token, orderItemId: cakeLine.id, rating: 5 }, origin)).toEqual({ ok: true });
    const rows = await withTenant(tenantId, (tx) => tx.select().from(productReviews).where(eq(productReviews.productId, tea.id)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rating: 4, body: "Lovely tea", status: "pending", reviewerFirstName: "Mona" });
    const evs = await events(tenantId, "review.submitted");
    expect(evs).toHaveLength(2);
    expect(evs[0].actorType).toBe("customer");
  });

  it("refuses a rating outside 1–5", async () => {
    const { tenantId, token, teaLine } = await boughtAndCompleted();
    for (const rating of [0, 6, 2.5, Number.NaN]) {
      expect(await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating }, origin))
        .toEqual({ ok: false, code: "invalid" });
    }
  });

  it("is rate-limited per client address", async () => {
    const { tenantId, token, teaLine } = await boughtAndCompleted();
    let last = { ok: true } as Awaited<ReturnType<typeof submitReview>>;
    // Failed attempts (here: an order line that does not exist) count too.
    for (let i = 0; i < 21; i++) {
      last = await submitReview(tenantId, { statusToken: token, orderItemId: "00000000-0000-0000-0000-000000000000", rating: 5 }, origin);
    }
    expect(last).toEqual({ ok: false, code: "rate_limited" });
    expect(await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating: 5 }, origin))
      .toEqual({ ok: false, code: "rate_limited" });
  });
});

describe("reviews — moderation and display", () => {
  it("only approved reviews count toward the average and show on the storefront", async () => {
    const { tenantId, token, teaLine, cakeLine, tea, cake, audit } = await boughtAndCompleted();
    await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating: 4, body: "Nice" }, origin);
    await submitReview(tenantId, { statusToken: token, orderItemId: cakeLine.id, rating: 2 }, origin);

    let menu = await getPublishedMenu(tenantId);
    const find = (id: string) => menu.categories.flatMap((c) => c.products).find((p) => p.id === id)!;
    expect(find(tea.id).rating).toBeNull();

    const queue = await listReviewsForModeration(tenantId, { status: "pending" });
    expect(queue).toHaveLength(2);
    const teaReview = queue.find((r) => r.productId === tea.id)!;
    expect(teaReview.productNameEn).toBe("Tea");
    await approveReview(tenantId, teaReview.id, audit);
    await replyToReview(tenantId, teaReview.id, "Thank <b>you</b>!", audit);
    const cakeReview = queue.find((r) => r.productId === cake.id)!;
    await hideReview(tenantId, cakeReview.id, audit);

    menu = await getPublishedMenu(tenantId);
    expect(find(tea.id).rating).toEqual({ average: 4, count: 1 });
    expect(find(cake.id).rating).toBeNull();
    const shown = await listApprovedReviews(tenantId, tea.id);
    expect(shown).toEqual([expect.objectContaining({ firstName: "Mona", rating: 4, body: "Nice", reply: "Thank you!" })]);
    expect(JSON.stringify(shown)).not.toMatch(/Sayed|0101/);
    expect(await listApprovedReviews(tenantId, cake.id)).toEqual([]);

    expect(await events(tenantId, "review.approved")).toHaveLength(1);
    expect(await events(tenantId, "review.hidden")).toHaveLength(1);
    expect(await events(tenantId, "review.replied")).toHaveLength(1);
  });

  it("averages approved ratings to one decimal", async () => {
    const ctx = await boughtAndCompleted();
    const { tenantId, branch, tea, audit } = ctx;
    // Two more completed orders of the same product → ratings 5, 4, 4.
    const tokens = [ctx.token];
    const lineIds = [ctx.teaLine.id];
    for (let i = 0; i < 2; i++) {
      const p = await placeOrder(tenantId, {
        branchId: branch.id, fulfillmentType: "pickup", customerName: `Buyer${i}`, customerPhone: "01012345678",
        lines: [{ productId: tea.id, quantity: 1, selectedOptionIds: [] }],
      });
      await withTenant(tenantId, (tx) => tx.update(orders).set({ status: "completed" }).where(eq(orders.id, p.orderId)));
      const [l] = await withTenant(tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, p.orderId)));
      tokens.push(p.statusToken);
      lineIds.push(l.id);
    }
    const ratings = [5, 4, 4];
    for (let i = 0; i < 3; i++) {
      expect(await submitReview(tenantId, { statusToken: tokens[i], orderItemId: lineIds[i], rating: ratings[i] }, { ip: `198.51.100.${i}` })).toEqual({ ok: true });
    }
    for (const r of await listReviewsForModeration(tenantId, { status: "pending" })) await approveReview(tenantId, r.id, audit);
    const menu = await getPublishedMenu(tenantId);
    expect(menu.categories.flatMap((c) => c.products).find((p) => p.id === tea.id)?.rating).toEqual({ average: 4.3, count: 3 });
  });

  it("isolates reviews per tenant and fails closed outside withTenant", async () => {
    const a = await boughtAndCompleted();
    const b = await seedCatalogTenant();
    await submitReview(a.tenantId, { statusToken: a.token, orderItemId: a.teaLine.id, rating: 5 }, origin);
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(productReviews))).toHaveLength(1);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(productReviews))).toHaveLength(0);
    expect(await db.select().from(productReviews)).toHaveLength(0);
    const [r] = await withTenant(a.tenantId, (tx) => tx.select().from(productReviews));
    await expect(approveReview(b.tenantId, r.id)).rejects.toThrow();
  });
});

describe("reviews — refunded and duplicate lines (review #4)", () => {
  it("a fully refunded line cannot be reviewed; a partly refunded one still can", async () => {
    const ctx = await boughtAndCompleted();
    const { tenantId, token, teaLine, cakeLine, placed } = ctx;
    await refund(ctx, placed.orderId, [{ orderItemId: teaLine.id, quantity: 1 }, { orderItemId: cakeLine.id, quantity: 1 }]);
    expect(await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating: 5 }, origin))
      .toEqual({ ok: false, code: "refunded" });
    expect(await submitReview(tenantId, { statusToken: token, orderItemId: cakeLine.id, rating: 5 }, origin)).toEqual({ ok: true });
    const order = await getReviewableOrder(tenantId, token);
    expect(order?.lines.find((l) => l.orderItemId === teaLine.id)).toMatchObject({ reviewable: false, refunded: true });
    expect(order?.lines.find((l) => l.orderItemId === cakeLine.id)).toMatchObject({ refunded: false });
  });

  it("a fully refunded order (a refund with no lines) has no reviewable line", async () => {
    const ctx = await boughtAndCompleted();
    await refund(ctx, ctx.placed.orderId, []);
    expect(await submitReview(ctx.tenantId, { statusToken: ctx.token, orderItemId: ctx.cakeLine.id, rating: 5 }, origin))
      .toEqual({ ok: false, code: "refunded" });
    expect((await getReviewableOrder(ctx.tenantId, ctx.token))?.lines.every((l) => l.refunded && !l.reviewable)).toBe(true);
  });

  it("a review whose line is later refunded leaves the storefront and the rating", async () => {
    const ctx = await boughtAndCompleted();
    const { tenantId, token, teaLine, tea, audit, placed } = ctx;
    await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating: 5, body: "Great" }, origin);
    const [r] = await listReviewsForModeration(tenantId, { status: "pending" });
    await approveReview(tenantId, r.id, audit);
    expect(await listApprovedReviews(tenantId, tea.id)).toHaveLength(1);

    await refund(ctx, placed.orderId, [{ orderItemId: teaLine.id, quantity: 1 }]);
    expect(await listApprovedReviews(tenantId, tea.id)).toEqual([]);
    const menu = await getPublishedMenu(tenantId);
    expect(menu.categories.flatMap((c) => c.products).find((p) => p.id === tea.id)?.rating).toBeNull();
    // The merchant still sees it, marked.
    expect((await listReviewsForModeration(tenantId))[0]).toMatchObject({ id: r.id, refunded: true });
  });

  it("two lines for the same product in one order allow one review", async () => {
    const ctx = await seedCatalogTenant();
    const branch = await createBranch(ctx.tenantId, { name: "Main" });
    await updateBranchOrdering(ctx.tenantId, branch.id, { acceptingOrders: true, openingHours: [] });
    const tea = await seedProduct(ctx.tenantId, ctx.category.id, { nameEn: "Tea", nameAr: "شاي" });
    await updateProduct(ctx.tenantId, tea.id, { isPublished: true });
    const placed = await placeOrder(ctx.tenantId, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Hana", customerPhone: "01012345678",
      lines: [{ productId: tea.id, quantity: 1, selectedOptionIds: [] }, { productId: tea.id, quantity: 3, selectedOptionIds: [] }],
    });
    await withTenant(ctx.tenantId, (tx) => tx.update(orders).set({ status: "completed" }).where(eq(orders.id, placed.orderId)));
    const lines = await withTenant(ctx.tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, placed.orderId)));
    expect(lines).toHaveLength(2);
    expect(await submitReview(ctx.tenantId, { statusToken: placed.statusToken, orderItemId: lines[0].id, rating: 4 }, origin)).toEqual({ ok: true });
    expect(await submitReview(ctx.tenantId, { statusToken: placed.statusToken, orderItemId: lines[1].id, rating: 1 }, origin))
      .toEqual({ ok: false, code: "already_reviewed" });
    const order = await getReviewableOrder(ctx.tenantId, placed.statusToken);
    expect(order?.lines.map((l) => [l.reviewable, l.review?.rating ?? null])).toEqual([[false, 4], [false, 4]]);
  });
});

describe("reviews — public reviewer name (review #11)", () => {
  it("never publishes something that looks like a phone number or an email address", () => {
    expect(publicReviewerName("Mona")).toBe("Mona");
    expect(publicReviewerName("أحمد")).toBe("أحمد");
    for (const bad of ["01012345678", "+201012345678", "+20", "٠١٠١٢٣٤٥٦٧٨", "mona@example.com", "mona@", "", "  ", "(010)", "user123456"]) {
      expect(publicReviewerName(bad)).toBeNull();
    }
  });

  it("derives the stored name from the order's customer name, and falls back to none for a phone or email", async () => {
    for (const [customerName, stored] of [["01012345678", ""], ["sara@example.com hi", ""], ["Sara Ali", "Sara"]] as const) {
      const ctx = await boughtAndCompleted("completed", customerName);
      await submitReview(ctx.tenantId, { statusToken: ctx.token, orderItemId: ctx.teaLine.id, rating: 5 }, origin);
      const [r] = await listReviewsForModeration(ctx.tenantId);
      await approveReview(ctx.tenantId, r.id, ctx.audit);
      const [shown] = await listApprovedReviews(ctx.tenantId, ctx.tea.id);
      expect(shown.firstName).toBe(stored === "" ? null : stored);
      expect(JSON.stringify(shown)).not.toMatch(/0101|@/);
    }
  });

  it("hides a phone-like name already stored before this rule", async () => {
    const ctx = await boughtAndCompleted();
    await submitReview(ctx.tenantId, { statusToken: ctx.token, orderItemId: ctx.teaLine.id, rating: 5 }, origin);
    await withTenant(ctx.tenantId, (tx) => tx.update(productReviews).set({ reviewerFirstName: "+201012345678" }));
    const [r] = await listReviewsForModeration(ctx.tenantId);
    await approveReview(ctx.tenantId, r.id, ctx.audit);
    expect((await listApprovedReviews(ctx.tenantId, ctx.tea.id))[0].firstName).toBeNull();
  });
});

describe("reviews — moderation edges (review #12)", () => {
  it("approving or hiding a review does not bump the catalog version (POS and import previews stay valid)", async () => {
    const { tenantId, token, teaLine, cakeLine, audit } = await boughtAndCompleted();
    await submitReview(tenantId, { statusToken: token, orderItemId: teaLine.id, rating: 5 }, origin);
    await submitReview(tenantId, { statusToken: token, orderItemId: cakeLine.id, rating: 1 }, origin);
    const before = await getCatalogVersion(tenantId);
    const [a, b] = await listReviewsForModeration(tenantId);
    await approveReview(tenantId, a.id, audit);
    await hideReview(tenantId, b.id, audit);
    expect(await getCatalogVersion(tenantId)).toBe(before);
  });

  it("a malformed review id is 'not found', not a database error", async () => {
    const { tenantId, audit } = await boughtAndCompleted();
    for (const bad of ["not-a-uuid", "", "1; drop table x"]) {
      await expect(approveReview(tenantId, bad, audit)).rejects.toBeInstanceOf(ReviewNotFoundError);
      await expect(hideReview(tenantId, bad, audit)).rejects.toBeInstanceOf(ReviewNotFoundError);
      await expect(replyToReview(tenantId, bad, "hi", audit)).rejects.toBeInstanceOf(ReviewNotFoundError);
    }
  });
});
