import { publicApiRoute } from "@/server/public-api/handler";
import { changeOrderStatusHandler } from "@/server/public-api/endpoints/people";

export const POST = publicApiRoute<{ id: string }>({ scope: "orders:write", write: true }, changeOrderStatusHandler);
