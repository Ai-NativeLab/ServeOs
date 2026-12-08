import type { Category, Product, ModifierGroupWithOptions } from "@/server/catalog/schema";
import type { Order, OrderItem, OrderStatusEvent } from "@/server/ordering/schema";
import type { Customer } from "@/server/customers/schema";
import type { DeliveryArea } from "@/server/branches/schema";

/**
 * The v1 wire shapes. EXPLICIT ALLOW-LISTS, never a spread of the row: a new
 * column must be added here on purpose, so a future secret or internal field
 * (a password hash, a status token, a private proof URL) cannot leak by
 * default. Shared by the API responses and the webhook payloads so the two
 * never drift.
 */
const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

export function serializeCategory(c: Category) {
  return {
    id: c.id,
    name_en: c.nameEn,
    name_ar: c.nameAr,
    description_en: c.descriptionEn,
    description_ar: c.descriptionAr,
    image_url: c.imageUrl,
    sort_order: c.sortOrder,
    is_active: c.isActive,
    created_at: iso(c.createdAt),
  };
}

export function serializeProduct(p: Product, groups?: ModifierGroupWithOptions[]) {
  return {
    id: p.id,
    category_id: p.categoryId,
    name_en: p.nameEn,
    name_ar: p.nameAr,
    description_en: p.descriptionEn,
    description_ar: p.descriptionAr,
    base_price: p.basePrice,
    image_url: p.imageUrl,
    brand: p.brand,
    sku: p.sku,
    unit_of_measure: p.unitOfMeasure,
    requires_prescription: p.requiresPrescription,
    track_stock: p.trackStock,
    stock_quantity: p.stockQuantity,
    is_featured: p.isFeatured,
    is_published: p.isPublished,
    sort_order: p.sortOrder,
    created_at: iso(p.createdAt),
    ...(groups
      ? {
          modifier_groups: groups.map((g) => ({
            id: g.id,
            name_en: g.nameEn,
            name_ar: g.nameAr,
            required: g.required,
            min_selections: g.minSelections,
            max_selections: g.maxSelections,
            sort_order: g.sortOrder,
            options: g.options.map((o) => ({
              id: o.id, name_en: o.nameEn, name_ar: o.nameAr, price_delta: o.priceDelta, is_default: o.isDefault, sort_order: o.sortOrder,
            })),
          })),
        }
      : {}),
  };
}

export function serializeOrderItem(i: OrderItem) {
  return {
    id: i.id,
    product_id: i.productId,
    variant_id: i.variantId,
    name_en: i.nameEn,
    name_ar: i.nameAr,
    variant_name_en: i.variantNameEn,
    variant_name_ar: i.variantNameAr,
    unit_price: i.unitBasePrice,
    quantity: i.quantity,
    line_total: i.lineTotal,
    discount_amount: i.discountAmount,
    modifiers: i.selectedModifiers.map((m) => ({
      group_name_en: m.groupNameEn, group_name_ar: m.groupNameAr,
      option_name_en: m.optionNameEn, option_name_ar: m.optionNameAr, price_delta: m.priceDelta,
    })),
    dimensions: i.dimensions
      ? { length_mm: i.dimensions.lengthMm ?? null, width_mm: i.dimensions.widthMm ?? null, thickness_mm: i.dimensions.thicknessMm ?? null }
      : null,
  };
}

/** `statusToken` (the customer's tracking capability) and `paymentProofUrl`
 *  (a private upload) are deliberately absent. */
export function serializeOrder(o: Order, items?: OrderItem[], events?: OrderStatusEvent[]) {
  return {
    id: o.id,
    number: o.orderNumber,
    status: o.status,
    channel: o.channel,
    fulfillment_type: o.fulfillmentType,
    branch_id: o.branchId,
    payment_status: o.paymentStatus,
    payment_method: o.paymentMethod,
    payment_reference: o.paymentReference,
    rx_review_status: o.rxReviewStatus,
    customer: {
      id: o.customerId,
      name: o.customerName,
      phone: o.customerPhone,
      email: o.customerEmail,
    },
    delivery: o.fulfillmentType === "delivery"
      ? { area_id: o.deliveryAreaId, area_name: o.deliveryAreaNameSnapshot, address: o.deliveryAddressText }
      : null,
    notes: o.notes,
    subtotal: o.subtotal,
    discount_amount: o.discountAmount,
    vat_amount: o.vatAmount,
    service_charge_amount: o.serviceChargeAmount,
    delivery_fee: o.deliveryFee,
    total: o.total,
    scheduled_for: iso(o.scheduledFor),
    cancel_reason: o.cancelReason,
    placed_at: iso(o.placedAt),
    updated_at: iso(o.updatedAt),
    ...(items ? { items: items.map(serializeOrderItem) } : {}),
    ...(events
      ? { status_history: events.map((e) => ({ from: e.fromStatus, to: e.toStatus, reason: e.reason, at: iso(e.createdAt) })) }
      : {}),
  };
}

/** Never `passwordHash`. */
export function serializeCustomer(c: Customer) {
  return {
    id: c.id,
    name: c.name,
    email: c.email,
    phone: c.phone,
    default_address: c.defaultAddressText,
    trade_approved: c.tradeApproved,
    trade_discount_percent: c.tradeDiscountPercent,
    status: c.status,
    created_at: iso(c.createdAt),
  };
}

export function serializeDeliveryArea(a: DeliveryArea) {
  return {
    id: a.id,
    branch_id: a.branchId,
    name_en: a.nameEn,
    name_ar: a.nameAr,
    delivery_fee: a.deliveryFee,
    min_order_amount: a.minOrderAmount,
    eta_minutes: a.etaMinutes,
    is_active: a.isActive,
    sort_order: a.sortOrder,
  };
}
