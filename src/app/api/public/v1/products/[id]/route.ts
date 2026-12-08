import { publicApiRoute } from "@/server/public-api/handler";
import { getProductHandler, updateProductHandler } from "@/server/public-api/endpoints/catalog";

export const GET = publicApiRoute<{ id: string }>({ scope: "products:read" }, getProductHandler);
export const PATCH = publicApiRoute<{ id: string }>({ scope: "products:write", write: true }, updateProductHandler);
