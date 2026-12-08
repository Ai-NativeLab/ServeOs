import { publicApiRoute } from "@/server/public-api/handler";
import { getCustomerHandler } from "@/server/public-api/endpoints/people";

export const GET = publicApiRoute<{ id: string }>({ scope: "customers:read" }, getCustomerHandler);
