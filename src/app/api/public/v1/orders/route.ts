import { publicApiRoute } from "@/server/public-api/handler";
import { listOrdersHandler } from "@/server/public-api/endpoints/people";

export const GET = publicApiRoute({ scope: "orders:read" }, listOrdersHandler);
