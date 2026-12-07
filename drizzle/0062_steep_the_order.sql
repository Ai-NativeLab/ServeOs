CREATE TABLE "storefront_theme_preview_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "storefront_theme_preview_tokens" ADD CONSTRAINT "storefront_theme_preview_tokens_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "storefront_theme_preview_tokens_tenant_idx" ON "storefront_theme_preview_tokens" USING btree ("tenant_id","expires_at");--> statement-breakpoint
ALTER TABLE "storefront_themes" DROP COLUMN "preview_token_hash";--> statement-breakpoint
ALTER TABLE "storefront_themes" DROP COLUMN "preview_expires_at";--> statement-breakpoint
ALTER TABLE "storefront_theme_preview_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "storefront_theme_preview_tokens" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY storefront_theme_preview_tokens_isolation ON "storefront_theme_preview_tokens"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
