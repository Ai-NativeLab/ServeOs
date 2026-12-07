export {
  orders, orderItems, orderStatusEvents,
  type Order, type OrderItem, type OrderStatusEvent, type OrderWithItems, type OrderDetail,
  type OrderStatus, type FulfillmentType, type SelectedModifier,
} from "./schema";
export { nextStatuses, canTransition } from "./state-machine";
export {
  placeOrder, money, getOrderByToken, getOrder, listOrders, pendingOrderCount, transitionStatus, markPaid,
  type PlaceOrderInput, type PlaceOrderLine, type PlaceOrderResult, type ListOrdersOpts,
} from "./service";
export {
  OrderValidationError, BranchNotAcceptingOrdersError, AreaNotDeliverableError,
  MinimumOrderNotMetError, InvalidTransitionError, OrderNotFoundError,
} from "./errors";

// ── G7 order operations (#227) ───────────────────────────────────────────────
export {
  orderNotes, orderEditEvents, type OrderNote, type OrderEditEvent, type OrderEditSnapshot,
} from "./schema";
export {
  searchOrders, searchOrderRecords, parseOrderSearchParams, orderSearchQueryString, ORDER_VIEWS, ORDER_PAGE_SIZE,
  type OrderSearchFilters, type OrderListRow, type OrderSearchPage, type OrderRecord, type OrderView,
} from "./search";
export { bulkTransitionStatus, BULK_TRANSITION_LIMIT, type BulkTransitionResult } from "./bulk";
export { addOrderNote, listOrderNotes, countOrderNotes, ORDER_NOTE_MAX_LENGTH, type OrderActor } from "./notes";
export { assignOrder, listAssignableStaff, type AssignableStaff } from "./assignment";
export {
  editOrder, getOrderEditability, orderEditability, isAnythingEditable, listOrderEdits,
  type OrderEditPatch, type OrderEditResult, type OrderEditability,
} from "./edit";
export { describeOrderEdit, orderHistory, type OrderHistoryEntry } from "./edit-summary";
export { exportOrdersCsv, planOrdersExport, csvCell, EXPORT_ROW_CAP, EXPORTED_ORDER_FIELDS } from "./export";
export {
  BulkLimitExceededError, OrderNoteInvalidError, OrderAssigneeInvalidError, OrderNotEditableError, PosSaleNotReversibleHereError,
  OrderEditConflictError,
  type OrderEditRefusal,
} from "./errors";
