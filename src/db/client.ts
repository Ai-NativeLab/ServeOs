import { Pool } from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema";

// Lazily create the connection so importing this module never requires
// DATABASE_URL. A Next.js production build collects page data for every route
// (which imports this module transitively); the build must not need database
// credentials. The connection is created on first actual use at runtime.
//
// The pool is kept on globalThis rather than in a module variable. This module
// is evaluated more than once per process — the proxy is bundled apart from the
// routes, and the dev server re-evaluates modules on every hot reload — and
// each evaluation of a module-level `let` would open its own pool against the
// same database. One process, one pool.
type Shared = { pool: Pool; db: NodePgDatabase<typeof schema> };
const SHARED = Symbol.for("serveos.db");
const holder = globalThis as unknown as Record<symbol, Shared | undefined>;

function ensure(): Shared {
  const existing = holder[SHARED];
  // A pool that was ended (a test file's afterAll, a script's shutdown) is
  // useless to whoever asks next; replace it rather than hand it out.
  if (existing && !existing.pool.ended) return existing;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set — check .env.local / .env.test");
  }
  const pool = new Pool({ connectionString });
  const shared: Shared = { pool, db: drizzle(pool, { schema }) };
  holder[SHARED] = shared;
  return shared;
}

function lazy<T extends object>(pick: () => T): T {
  return new Proxy({} as T, {
    get(_target, prop) {
      const real = pick();
      const value = Reflect.get(real, prop, real);
      return typeof value === "function" ? value.bind(real) : value;
    },
  });
}

export const pool = lazy<Pool>(() => ensure().pool);
export const db = lazy<NodePgDatabase<typeof schema>>(() => ensure().db);
export type DB = NodePgDatabase<typeof schema>;
