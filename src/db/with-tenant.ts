import { sql } from "drizzle-orm";
import { db } from "./client";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type TenantTxConfig = NonNullable<Parameters<typeof db.transaction>[1]>;

/**
 * Runs `fn` inside a transaction with the Postgres session var `app.tenant_id`
 * set (transaction-local), so every query inside is constrained by RLS policies
 * to that tenant. Outside withTenant, RLS fails closed: no rows are visible.
 *
 * `config` is passed to BEGIN. The default (READ COMMITTED) gives every
 * statement its own snapshot; a reader that must see several tables as of ONE
 * moment asks for `{ isolationLevel: "repeatable read" }`.
 */
export async function withTenant<T>(
  tenantId: string, fn: (tx: Tx) => Promise<T> | T, config?: TenantTxConfig,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  }, config);
}
