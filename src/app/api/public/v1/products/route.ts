import { publicApiRoute } from "@/server/public-api/handler";
import { listProductsHandler, createProductHandler } from "@/server/public-api/endpoints/catalog";

export const GET = publicApiRoute({ scope: "products:read" }, listProductsHandler);
export const POST = publicApiRoute({ scope: "products:write", write: true }, createProductHandler);
