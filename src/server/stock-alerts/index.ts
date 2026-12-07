/** G9 "tell me when it's back": shopper requests, the sweep that emails them, unsubscribe, merchant demand. */
export { backInStockRequests, backInStockOptouts, backInStockStatusEnum, type BackInStockRequest } from "./schema";
export {
  requestBackInStock, processBackInStock, processBackInStockAllTenants, unsubscribeBackInStock,
  isUnsubscribeTokenUsable, listBackInStockDemand, backInStockEmail, normalizeEmail,
  purgeClosedBackInStockRequests, optOutHash,
  MAX_OPEN_PER_ADDRESS, BACK_IN_STOCK_TEMPLATE, BACK_IN_STOCK_BATCH, CLOSED_REQUEST_RETENTION_DAYS,
  type BackInStockRequestInput, type BackInStockResult, type DemandRow,
} from "./service";
export { notifyBackInStockNow } from "./trigger";
