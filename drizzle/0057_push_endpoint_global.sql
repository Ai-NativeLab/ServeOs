DROP INDEX "push_subscriptions_tenant_endpoint";--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD COLUMN "session_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_endpoint" ON "push_subscriptions" USING btree ("endpoint");--> statement-breakpoint
CREATE INDEX "push_subscriptions_session" ON "push_subscriptions" USING btree ("session_hash");--> statement-breakpoint
DROP POLICY push_subscriptions_isolation ON "push_subscriptions";--> statement-breakpoint
CREATE POLICY push_subscriptions_isolation ON "push_subscriptions"
  USING (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    OR endpoint = nullif(current_setting('app.push_endpoint', true), '')
  )
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
