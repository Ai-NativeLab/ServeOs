import { publicApiRoute } from "@/server/public-api/handler";
import { getOrderHandler } from "@/server/public-api/endpoints/people";

export const GET = publicApiRoute<{ id: string }>({ scope: "orders:read" }, getOrderHandler);
