CREATE TABLE "landing_page_views" (
	"tenant_id" uuid NOT NULL,
	"landing_page_id" uuid NOT NULL,
	"day" date NOT NULL,
	"visitor" text NOT NULL,
	CONSTRAINT "landing_page_views_landing_page_id_day_visitor_pk" PRIMARY KEY("landing_page_id","day","visitor")
);
--> statement-breakpoint
ALTER TABLE "landing_page_views" ADD CONSTRAINT "landing_page_views_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "landing_page_views" ADD CONSTRAINT "landing_page_views_landing_page_id_landing_pages_id_fk" FOREIGN KEY ("landing_page_id") REFERENCES "public"."landing_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Hand-appended: drizzle-kit emits no FORCE RLS policies.
ALTER TABLE "landing_page_views" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "landing_page_views" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY landing_page_views_isolation ON "landing_page_views"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
