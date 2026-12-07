ALTER TYPE "public"."order_status" ADD VALUE 'awaiting_pickup';--> statement-breakpoint
ALTER TYPE "public"."order_status" ADD VALUE 'in_delivery';--> statement-breakpoint
ALTER TYPE "public"."order_status" ADD VALUE 'delivered';--> statement-breakpoint
ALTER TYPE "public"."order_status" ADD VALUE 'returning';--> statement-breakpoint
ALTER TYPE "public"."order_status" ADD VALUE 'returned';