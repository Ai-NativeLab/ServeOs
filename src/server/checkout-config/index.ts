/** Checkout configuration (G4, #226): the store's field registry. Rules: `@/lib/checkout-fields`. */
export { checkoutFields, type CheckoutFieldRecord } from "./schema";
export { getCheckoutFields, getCheckoutFieldsForCountry, saveCheckoutField, moveCheckoutField, listCheckoutFieldRows } from "./service";
export { CheckoutFieldConfigError, type ResolvedCheckoutField, type CheckoutFieldKey } from "@/lib/checkout-fields";
export { CheckoutFieldError } from "./errors";
