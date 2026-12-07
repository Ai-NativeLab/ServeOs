CREATE TYPE "public"."catalog_slug_kind" AS ENUM('product', 'category');--> statement-breakpoint
CREATE TABLE "catalog_slug_redirects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" "catalog_slug_kind" NOT NULL,
	"old_slug" text NOT NULL,
	"target_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "slug" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "seo_title_en" text;--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "seo_title_ar" text;--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "seo_description_en" text;--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "seo_description_ar" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "slug" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "seo_title_en" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "seo_title_ar" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "seo_description_en" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "seo_description_ar" text;--> statement-breakpoint
ALTER TABLE "catalog_slug_redirects" ADD CONSTRAINT "catalog_slug_redirects_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_slug_redirects_slug" ON "catalog_slug_redirects" USING btree ("tenant_id","kind","old_slug");--> statement-breakpoint
ALTER TABLE "catalog_slug_redirects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "catalog_slug_redirects" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY catalog_slug_redirects_isolation ON "catalog_slug_redirects"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
-- G2 (#224), part 1 of 2: structure only, so this migration's ACCESS EXCLUSIVE
-- locks (ADD COLUMN with a constant default is a catalog-only change) are
-- released at its own commit, before the backfill in the next migration.
--
-- Every insert path that brings no slug (seed scripts, tests, the app version
-- still running while this deploys) gets one from this trigger: name_en's
-- slug, made unique among the tenant's live slugs AND its retired ones (a slug
-- that still redirects is never reused). The catalog service passes its own
-- transliterated slug, allocated under a lock (src/server/seo/slugs.ts).
-- The check runs with the inserting session's app.tenant_id, i.e. under RLS.
CREATE OR REPLACE FUNCTION catalog_assign_slug() RETURNS trigger AS $$
DECLARE
  base text;
  candidate text;
  n int := 2;
  taken boolean;
  slug_kind text := CASE TG_TABLE_NAME WHEN 'products' THEN 'product' ELSE 'category' END;
BEGIN
  IF NEW.slug IS NOT NULL AND NEW.slug <> '' THEN
    RETURN NEW;
  END IF;
  base := NULLIF(trim(both '-' from left(trim(both '-' from regexp_replace(lower(NEW.name_en), '[^a-z0-9]+', '-', 'g')), 80)), '');
  IF base IS NULL THEN
    base := 'item-' || left(replace(NEW.id::text, '-', ''), 8);
  END IF;
  candidate := base;
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE tenant_id = $1 AND slug = $2)', TG_TABLE_NAME)
      INTO taken USING NEW.tenant_id, candidate;
    IF NOT taken THEN
      SELECT EXISTS (SELECT 1 FROM catalog_slug_redirects r
        WHERE r.tenant_id = NEW.tenant_id AND r.kind::text = slug_kind AND r.old_slug = candidate) INTO taken;
    END IF;
    EXIT WHEN NOT taken;
    candidate := left(base, 76) || '-' || n;
    n := n + 1;
  END LOOP;
  NEW.slug := candidate;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER products_assign_slug BEFORE INSERT ON "products" FOR EACH ROW EXECUTE FUNCTION catalog_assign_slug();--> statement-breakpoint
CREATE TRIGGER categories_assign_slug BEFORE INSERT ON "categories" FOR EACH ROW EXECUTE FUNCTION catalog_assign_slug();
