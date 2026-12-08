import { publicApiRoute } from "@/server/public-api/handler";
import { listCategoriesHandler, createCategoryHandler } from "@/server/public-api/endpoints/catalog";

export const GET = publicApiRoute({ scope: "products:read" }, listCategoriesHandler);
export const POST = publicApiRoute({ scope: "products:write", write: true }, createCategoryHandler);
