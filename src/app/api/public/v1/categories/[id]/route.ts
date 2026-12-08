import { publicApiRoute } from "@/server/public-api/handler";
import { getCategoryHandler, updateCategoryHandler } from "@/server/public-api/endpoints/catalog";

export const GET = publicApiRoute<{ id: string }>({ scope: "products:read" }, getCategoryHandler);
export const PATCH = publicApiRoute<{ id: string }>({ scope: "products:write", write: true }, updateCategoryHandler);
