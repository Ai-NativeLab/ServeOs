import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getTenantById } from "@/server/tenancy";
import { tenantOfflineMethods, type TenantOfflineMethod } from "./methods.schema";
import type { OfflineMethodType } from "./types";
import { validatePayToDetail, normalizeAccountNumber } from "./validation";
import { InvalidPayToDetailError } from "./errors";

export type OfflineMethodInput = {
  id?: string;
  type: OfflineMethodType;
  label: string;
  /** The number / address the shopper pays to. For `bank`: the account number or IBAN. */
  payToDetail?: string | null;
  /** Bank transfer only — required for it, ignored (stored null) for every other type. */
  bankName?: string | null;
  accountHolder?: string | null;
  enabled?: boolean;
  sortOrder?: number;
};

export async function listOfflineMethods(tenantId: string): Promise<TenantOfflineMethod[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(tenantOfflineMethods).orderBy(tenantOfflineMethods.sortOrder),
  );
}

export async function listEnabledOfflineMethods(tenantId: string): Promise<TenantOfflineMethod[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(tenantOfflineMethods).where(eq(tenantOfflineMethods.enabled, true)).orderBy(tenantOfflineMethods.sortOrder),
  );
}

export async function isMethodEnabled(tenantId: string, type: OfflineMethodType): Promise<boolean> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(tenantOfflineMethods).where(and(eq(tenantOfflineMethods.type, type), eq(tenantOfflineMethods.enabled, true))).limit(1),
  );
  return !!row;
}

export async function upsertOfflineMethod(tenantId: string, input: OfflineMethodInput): Promise<TenantOfflineMethod> {
  const tenant = await getTenantById(tenantId);
  const country = tenant?.country ?? "EG";
  if (!validatePayToDetail(input.type, input.payToDetail, country)) {
    throw new InvalidPayToDetailError(input.type);
  }
  // A bank transfer is three facts, not one line of free text: the shopper
  // needs the bank and the account holder to recognise the payee in their app.
  const isBank = input.type === "bank";
  const bankName = isBank ? input.bankName?.trim() || null : null;
  const accountHolder = isBank ? input.accountHolder?.trim() || null : null;
  if (isBank && !bankName) throw new InvalidPayToDetailError("bank", "bank_name");
  if (isBank && !accountHolder) throw new InvalidPayToDetailError("bank", "account_holder");
  const payToDetail = isBank && input.payToDetail ? normalizeAccountNumber(input.payToDetail) : input.payToDetail ?? null;

  if (input.id) {
    const [row] = await withTenant(tenantId, (tx) =>
      tx.update(tenantOfflineMethods)
        .set({ type: input.type, label: input.label, payToDetail, bankName, accountHolder, enabled: input.enabled ?? true, sortOrder: input.sortOrder ?? 0 })
        .where(eq(tenantOfflineMethods.id, input.id!))
        .returning(),
    );
    if (!row) throw new Error("Offline method not found");
    return row;
  }
  const [row] = await withTenant(tenantId, (tx) =>
    tx.insert(tenantOfflineMethods)
      .values({ tenantId, type: input.type, label: input.label, payToDetail, bankName, accountHolder, enabled: input.enabled ?? true, sortOrder: input.sortOrder ?? 0 })
      .onConflictDoUpdate({
        target: [tenantOfflineMethods.tenantId, tenantOfflineMethods.type],
        set: {
          label: input.label,
          payToDetail,
          bankName,
          accountHolder,
          enabled: input.enabled ?? true,
          sortOrder: input.sortOrder ?? 0,
        },
      })
      .returning(),
  );
  return row;
}

export async function deleteOfflineMethod(tenantId: string, id: string): Promise<void> {
  await withTenant(tenantId, (tx) => tx.delete(tenantOfflineMethods).where(eq(tenantOfflineMethods.id, id)));
}
