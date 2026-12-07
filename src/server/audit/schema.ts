import { pgTable, uuid, text, timestamp, jsonb, bigint, smallint, char, pgEnum, uniqueIndex, index } from "drizzle-orm/pg-core";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { users } from "@/server/auth/schema";

export const auditActorTypeEnum = pgEnum("audit_actor_type", ["user", "system", "device", "customer"]);

/**
 * Append-only, tenant-scoped, hash-chained. One row per mutating action, auth
 * event, or sensitive read. Never updated, never deleted — the
 * audit_events_append_only trigger enforces it, and is the FIRST line of
 * defence: an ordinary writer (the app role, an injected statement) cannot
 * rewrite a row at all. The hash chain is the second, for whoever can disable
 * a trigger. The trigger steps aside only for foreign-key actions
 * (`pg_trigger_depth() > 0`, so a tenant can be deleted), which is how a
 * hard-deleted branch nulls `branch_id` — the chain is what reports that. `seq`/`prevHash`/`entryHash`
 * are set by recordAuditEvent under the per-tenant advisory lock; `createdAt`
 * is captured from the DB clock inside the tx and is part of the hash, so it
 * cannot be back-dated after the fact.
 */
export const auditEvents = pgTable("audit_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
  actorUserId: uuid("actor_user_id").references(() => users.id),
  actorType: auditActorTypeEnum("actor_type").notNull(),
  action: text("action").notNull(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id").notNull(),
  summary: text("summary").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  fingerprint: jsonb("fingerprint").$type<Record<string, unknown>>().notNull().default({}),
  seq: bigint("seq", { mode: "number" }).notNull(),
  prevHash: char("prev_hash", { length: 64 }).notNull(),
  entryHash: char("entry_hash", { length: 64 }).notNull(),
  /**
   * Which canonical form `entryHash` was computed with (#170) — see
   * ./canonical.ts. The DEFAULT of 1 is what every row written before the
   * column existed receives, and v1 is the nine-field form those rows were
   * hashed with, so they keep verifying untouched. `recordAuditEvent` always
   * states the current version explicitly. (A build from before the column
   * existed, still serving during a deploy, omits it and gets 1 — which is the
   * form it hashes with, so its rows verify too.)
   */
  hashVersion: smallint("hash_version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("audit_events_tenant_seq").on(t.tenantId, t.seq),
  index("audit_events_tenant_created").on(t.tenantId, t.createdAt),
  index("audit_events_tenant_entity").on(t.tenantId, t.entityType, t.entityId),
  index("audit_events_tenant_action").on(t.tenantId, t.action),
]);

/** The current tip of a tenant's chain. Read-and-advanced under the advisory lock. */
export const auditChainHeads = pgTable("audit_chain_heads", {
  tenantId: uuid("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  seq: bigint("seq", { mode: "number" }).notNull(),
  headHash: char("head_hash", { length: 64 }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AuditEvent = typeof auditEvents.$inferSelect;
export type AuditChainHead = typeof auditChainHeads.$inferSelect;
