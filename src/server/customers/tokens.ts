import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull, ne } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { isUuid } from "@/lib/uuid";
import { customerTokens, type CustomerToken, type CustomerTokenPurpose } from "./schema";

/**
 * The single-use links mailed to customers (R7): password reset and email
 * verification.
 *
 * A link's token is `<id>.<secret>`. The id only finds the row; the secret is
 * what proves the link, and the database holds nothing but its sha256. The
 * comparison is constant-time and happens AFTER the row is found by id, so
 * the secret never takes part in an index lookup whose timing could leak it.
 * Nothing here logs a token, and nothing returns one except `issue`, once.
 */

const sha256 = (value: string) => createHash("sha256").update(value).digest();

function parseToken(raw: string): { id: string; secret: string } | null {
  const dot = raw.indexOf(".");
  if (dot < 0) return null;
  const id = raw.slice(0, dot);
  const secret = raw.slice(dot + 1);
  return isUuid(id) && secret.length > 0 ? { id, secret } : null;
}

/** Stores a new token for the customer and returns the raw value for the link. */
export async function issueCustomerToken(
  tx: Tx,
  input: { tenantId: string; customerId: string; purpose: CustomerTokenPurpose; ttlMs: number; now: Date },
): Promise<{ id: string; raw: string }> {
  const id = randomUUID();
  const secret = randomBytes(32).toString("base64url");
  await tx.insert(customerTokens).values({
    id,
    tenantId: input.tenantId,
    customerId: input.customerId,
    purpose: input.purpose,
    tokenHash: sha256(secret).toString("hex"),
    expiresAt: new Date(input.now.getTime() + input.ttlMs),
    createdAt: input.now,
  });
  return { id, raw: `${id}.${secret}` };
}

/** The token's row if the raw value proves it and it can still be spent; otherwise null. */
export async function findCustomerToken(
  tx: Tx,
  purpose: CustomerTokenPurpose,
  raw: string,
  now: Date,
): Promise<CustomerToken | null> {
  const parsed = parseToken(raw);
  if (!parsed) return null;
  const [row] = await tx.select().from(customerTokens)
    .where(and(eq(customerTokens.id, parsed.id), eq(customerTokens.purpose, purpose)))
    .limit(1);
  if (!row) return null;
  const stored = Buffer.from(row.tokenHash, "hex");
  const given = sha256(parsed.secret);
  if (stored.length !== given.length || !timingSafeEqual(stored, given)) return null;
  if (row.usedAt !== null || row.expiresAt.getTime() <= now.getTime()) return null;
  return row;
}

/** Spends the token: returns its row and marks it used, or null if it cannot be spent. */
export async function consumeCustomerToken(
  tx: Tx,
  purpose: CustomerTokenPurpose,
  raw: string,
  now: Date,
): Promise<CustomerToken | null> {
  const row = await findCustomerToken(tx, purpose, raw, now);
  if (!row) return null;
  // The conditions are repeated in the UPDATE so that two requests racing on
  // one link cannot both spend it: only one statement finds it unused.
  const [spent] = await tx.update(customerTokens).set({ usedAt: now })
    .where(and(eq(customerTokens.id, row.id), isNull(customerTokens.usedAt), gt(customerTokens.expiresAt, now)))
    .returning();
  return spent ?? null;
}

/**
 * Retires every unspent token of this purpose the customer still holds —
 * except `keepId`, the one just issued. Called only once the new link's email
 * has been accepted for delivery: until then the older link is the only one
 * the customer actually has.
 */
export async function retireCustomerTokens(
  tx: Tx,
  customerId: string,
  purpose: CustomerTokenPurpose,
  now: Date,
  keepId?: string,
): Promise<void> {
  await tx.update(customerTokens).set({ usedAt: now })
    .where(and(
      eq(customerTokens.customerId, customerId), eq(customerTokens.purpose, purpose), isNull(customerTokens.usedAt),
      keepId ? ne(customerTokens.id, keepId) : undefined,
    ));
}

/** Withdraws a token whose email never left: a link nobody received must not exist. */
export async function discardCustomerToken(tx: Tx, tokenId: string): Promise<void> {
  await tx.delete(customerTokens).where(eq(customerTokens.id, tokenId));
}
