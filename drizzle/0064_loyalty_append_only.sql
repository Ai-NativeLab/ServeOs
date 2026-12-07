-- Loyalty tables are append-only (review #2, loyalty spec §3).
--
-- 0063 refused UPDATE on loyalty_ledger and nothing else: a direct DELETE or a
-- TRUNCATE rewrote a customer's balance silently. This adds, on all three
-- loyalty tables:
--   * a row-level BEFORE DELETE refusal — loyalty_ledger (the balance itself),
--     loyalty_wallets (deleting one would cascade the ledger away) and
--     loyalty_claims (a hold is evidence of what a till reserved);
--   * a statement-level BEFORE TRUNCATE refusal (row triggers never fire on
--     TRUNCATE);
--   * a row-level BEFORE UPDATE refusal on loyalty_wallets (re-pointing
--     phone_key would hand a balance to another handset). loyalty_claims keeps
--     its UPDATEs: redeeming and releasing a hold are updates by design.
--
-- The DELETE refusals use `WHEN (pg_trigger_depth() = 0)`, the 0034 pattern for
-- stock_ledger and audit_events: deleting a TENANT still cascades through
-- (offboarding, demo reset, fixtures), while every direct DELETE is refused.
-- Reaching the cascade requires deleting the tenant row, which destroys the
-- whole tenant regardless.
--
-- LIMIT (documented in the spec): the runtime role owns these tables, and an
-- owner can `ALTER TABLE … DISABLE TRIGGER` or drop them. These triggers stop
-- mistakes and application-level bugs, not a compromised app role. The fix is
-- to run migrations as a separate owner role and give the runtime role only
-- SELECT/INSERT (plus UPDATE on loyalty_claims) — an infrastructure change
-- recommended in the spec, not made here.
CREATE FUNCTION loyalty_refuse_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % rejected', TG_TABLE_NAME, TG_OP;
END
$$;--> statement-breakpoint
CREATE TRIGGER loyalty_ledger_no_delete BEFORE DELETE ON "loyalty_ledger"
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION loyalty_refuse_mutation();--> statement-breakpoint
CREATE TRIGGER loyalty_ledger_no_truncate BEFORE TRUNCATE ON "loyalty_ledger"
  FOR EACH STATEMENT EXECUTE FUNCTION loyalty_refuse_mutation();--> statement-breakpoint
CREATE TRIGGER loyalty_wallets_no_delete BEFORE DELETE ON "loyalty_wallets"
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION loyalty_refuse_mutation();--> statement-breakpoint
CREATE TRIGGER loyalty_wallets_no_update BEFORE UPDATE ON "loyalty_wallets"
  FOR EACH ROW EXECUTE FUNCTION loyalty_refuse_mutation();--> statement-breakpoint
CREATE TRIGGER loyalty_wallets_no_truncate BEFORE TRUNCATE ON "loyalty_wallets"
  FOR EACH STATEMENT EXECUTE FUNCTION loyalty_refuse_mutation();--> statement-breakpoint
CREATE TRIGGER loyalty_claims_no_delete BEFORE DELETE ON "loyalty_claims"
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION loyalty_refuse_mutation();--> statement-breakpoint
CREATE TRIGGER loyalty_claims_no_truncate BEFORE TRUNCATE ON "loyalty_claims"
  FOR EACH STATEMENT EXECUTE FUNCTION loyalty_refuse_mutation();
