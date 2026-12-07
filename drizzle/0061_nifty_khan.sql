CREATE TABLE "storefront_themes" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"draft" jsonb,
	"published" jsonb,
	"previous" jsonb,
	"published_at" timestamp with time zone,
	"published_by" uuid,
	"preview_token_hash" text,
	"preview_expires_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "storefront_themes" ADD CONSTRAINT "storefront_themes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storefront_themes" ADD CONSTRAINT "storefront_themes_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storefront_themes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "storefront_themes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY storefront_themes_isolation ON "storefront_themes"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
