import { publicApiRoute } from "@/server/public-api/handler";
import { listDeliveryAreasHandler } from "@/server/public-api/endpoints/people";

export const GET = publicApiRoute({ scope: "delivery_areas:read" }, listDeliveryAreasHandler);
