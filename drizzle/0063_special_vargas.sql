ALTER TYPE "public"."promotion_type" ADD VALUE 'quantity_tiers';--> statement-breakpoint
ALTER TABLE "promotions" ADD COLUMN "tiers" jsonb;