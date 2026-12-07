ALTER TABLE "loyalty_claims" ADD COLUMN "verification" text DEFAULT 'name' NOT NULL;--> statement-breakpoint
ALTER TABLE "loyalty_claims" ADD COLUMN "otp_hash" text;--> statement-breakpoint
ALTER TABLE "loyalty_claims" ADD COLUMN "otp_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "loyalty_claims" ADD COLUMN "otp_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "loyalty_claims" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "loyalty_programs" ADD COLUMN "till_spend_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "loyalty_programs" ADD COLUMN "till_spend_limit" numeric DEFAULT '100.00' NOT NULL;