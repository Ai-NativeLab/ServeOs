-- G2 slug backfill (#224), part 2 of 2: give every EXISTING product and
-- category a slug, then make slugs unique per tenant.
--
-- ROW-LEVEL SECURITY STAYS ON. products and categories are FORCE RLS, so even
-- their owner sees no rows without app.tenant_id. Instead of lifting FORCE
-- (an ACCESS EXCLUSIVE lock, and the app role bypassing RLS meanwhile), the
-- block below visits one tenant at a time and sets app.tenant_id with
-- set_config(..., true) — exactly what withTenant() does — so each UPDATE
-- touches only that tenant's rows, under its policy.
--
-- Slug = name_en lower-cased, runs of anything but [a-z0-9] -> '-', trimmed,
-- at most 80 characters; 'item-<8 hex of id>' when nothing is left (an
-- Arabic-only name: the app transliterates on create, SQL does not). Only rows
-- still without a slug are touched; the first row (oldest) for a base keeps
-- it unless a row inserted since part 1 (trigger) already holds it; every
-- other duplicate gets '-<6 hex of id>'.
--
-- LOCKS. The UPDATEs take ROW EXCLUSIVE (reads continue; writes to the same
-- rows wait) and the two unique indexes are built with plain CREATE UNIQUE
-- INDEX (SHARE lock: reads continue, catalog writes wait until commit). They
-- cannot be built CONCURRENTLY: src/db/run-migrations.ts runs every migration
-- file inside a transaction, and CREATE INDEX CONCURRENTLY cannot run in one.
-- Deploy in a quiet window (docs/references/environments.md).
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT id FROM tenants ORDER BY id LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);

    WITH base AS (
      SELECT id, created_at,
        COALESCE(NULLIF(trim(both '-' from left(trim(both '-' from regexp_replace(lower(name_en), '[^a-z0-9]+', '-', 'g')), 80)), ''),
                 'item-' || left(replace(id::text, '-', ''), 8)) AS b
      FROM products WHERE tenant_id = t.id AND slug = ''
    ), numbered AS (
      SELECT id, b, row_number() OVER (PARTITION BY b ORDER BY created_at, id) AS n FROM base
    )
    UPDATE products p SET slug = CASE
        WHEN n.n = 1 AND NOT EXISTS (SELECT 1 FROM products x WHERE x.tenant_id = t.id AND x.slug = n.b) THEN n.b
        ELSE left(n.b, 73) || '-' || left(replace(p.id::text, '-', ''), 6)
      END
    FROM numbered n WHERE n.id = p.id AND p.tenant_id = t.id;

    WITH base AS (
      SELECT id, created_at,
        COALESCE(NULLIF(trim(both '-' from left(trim(both '-' from regexp_replace(lower(name_en), '[^a-z0-9]+', '-', 'g')), 80)), ''),
                 'item-' || left(replace(id::text, '-', ''), 8)) AS b
      FROM categories WHERE tenant_id = t.id AND slug = ''
    ), numbered AS (
      SELECT id, b, row_number() OVER (PARTITION BY b ORDER BY created_at, id) AS n FROM base
    )
    UPDATE categories c SET slug = CASE
        WHEN n.n = 1 AND NOT EXISTS (SELECT 1 FROM categories x WHERE x.tenant_id = t.id AND x.slug = n.b) THEN n.b
        ELSE left(n.b, 73) || '-' || left(replace(c.id::text, '-', ''), 6)
      END
    FROM numbered n WHERE n.id = c.id AND c.tenant_id = t.id;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX "categories_tenant_slug" ON "categories" USING btree ("tenant_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "products_tenant_slug" ON "products" USING btree ("tenant_id","slug");