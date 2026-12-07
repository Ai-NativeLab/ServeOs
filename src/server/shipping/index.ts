export { shippingZones, type ShippingZone, type ShippingAddress } from "./schema";
export {
  listShippingZones, listActiveShippingZones, createShippingZone, updateShippingZone, deleteShippingZone,
  MAX_ETA_DAYS, type ShippingZoneInput, type ShippingZonePatch,
} from "./service";
export { ShippingNotAvailableError, InvalidShippingZoneError, ShippingAreaOverlapError, ShippingZoneNotFoundError } from "./errors";
export { areaKey } from "./areas";
