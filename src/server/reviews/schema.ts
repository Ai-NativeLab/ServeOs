import { pgTable, pgEnum, uuid, text, timestamp, smallint, uniqueIndex, index, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";
import { products } from "@/server/catalog/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { users } from "@/server/auth/schema";

export const reviewStatusEnum = pgEnum("review_status", ["pending", "approved", "hidden"]);

/**
 * G9: a buyer's rating of one product they received. One per ORDER LINE
 * (`order_item_id` unique) and one per product per order (`order_id,
 * product_id` unique), so a product bought in two orders can be reviewed once
 * per order. Written only through `submitReview`, which proves purchase by
 * the completed order's status link. Every review starts `pending`; only
 * `approved` ones are shown and counted. The reviewer is stored and shown by
 * first name only.
 */
export const productReviews = pgTable("product_reviews", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  orderItemId: uuid("order_item_id").notNull().references(() => orderItems.id, { onDelete: "cascade" }),
  customerId: uuid("customer_id"),
  reviewerFirstName: text("reviewer_first_name").notNull(),
  rating: smallint("rating").notNull(),
  body: text("body"),
  status: reviewStatusEnum("status").notNull().default("pending"),
  reply: text("reply"),
  repliedAt: timestamp("replied_at", { withTimezone: true }),
  moderatedAt: timestamp("moderated_at", { withTimezone: true }),
  moderatedByUserId: uuid("moderated_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("product_reviews_order_item").on(t.orderItemId),
  // Two lines of the same product in one order are one purchase: one review.
  uniqueIndex("product_reviews_order_product").on(t.orderId, t.productId),
  index("product_reviews_product_status").on(t.tenantId, t.productId, t.status),
  index("product_reviews_status_created").on(t.tenantId, t.status, t.createdAt),
  check("product_reviews_rating_range", sql`${t.rating} BETWEEN 1 AND 5`),
]);

export type ProductReview = typeof productReviews.$inferSelect;
export type ReviewStatus = (typeof reviewStatusEnum.enumValues)[number];
