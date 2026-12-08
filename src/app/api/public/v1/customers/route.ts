import { publicApiRoute } from "@/server/public-api/handler";
import { listCustomersHandler } from "@/server/public-api/endpoints/people";

export const GET = publicApiRoute({ scope: "customers:read" }, listCustomersHandler);
