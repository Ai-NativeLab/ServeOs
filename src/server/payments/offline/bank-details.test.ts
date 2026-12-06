import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { upsertOfflineMethod, listOfflineMethods } from "./methods";
import { validatePayToDetail, isMethodConfigValid, normalizeAccountNumber } from "./validation";
import { InvalidPayToDetailError } from "./errors";

async function tenant(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  return t;
}

const IBAN = "EG380019000500000000263180002";
const bank = { type: "bank" as const, label: "Bank transfer", payToDetail: IBAN, bankName: "National Bank of Egypt", accountHolder: "Roma Foods LLC" };

describe("bank account number", () => {
  it("accepts an IBAN or a plain account number, however it was spaced", () => {
    expect(validatePayToDetail("bank", IBAN)).toBe(true);
    expect(validatePayToDetail("bank", "EG38 0019 0005 0000 0000 2631 8000 2")).toBe(true);
    expect(validatePayToDetail("bank", "sa03 8000 0000 6080 1016 7519")).toBe(true);
    expect(validatePayToDetail("bank", "1234567890")).toBe(true);
    expect(validatePayToDetail("bank", "1234-5678-9012")).toBe(true);
  });

  it("refuses free text, a too-short number and an empty value", () => {
    for (const v of ["call me for details", "12345", "EG38", "", "   ", null, undefined, "IBAN: ask at the till"]) {
      expect(validatePayToDetail("bank", v), String(v)).toBe(false);
    }
  });

  it("is stored without its spacing, upper-cased", () => {
    expect(normalizeAccountNumber(" eg38 0019-0005 0000 0000 2631 8000 2 ")).toBe(IBAN);
  });
});

describe("isMethodConfigValid", () => {
  it("needs all three bank fields", () => {
    expect(isMethodConfigValid(bank, "EG")).toBe(true);
    expect(isMethodConfigValid({ ...bank, bankName: "" }, "EG")).toBe(false);
    expect(isMethodConfigValid({ ...bank, bankName: null }, "EG")).toBe(false);
    expect(isMethodConfigValid({ ...bank, accountHolder: "  " }, "EG")).toBe(false);
    expect(isMethodConfigValid({ ...bank, payToDetail: "ask me" }, "EG")).toBe(false);
  });

  it("asks nothing extra of the wallet methods", () => {
    expect(isMethodConfigValid({ type: "vodafone_cash", payToDetail: "01012345678", bankName: null, accountHolder: null }, "EG")).toBe(true);
    expect(isMethodConfigValid({ type: "vodafone_cash", payToDetail: "nope", bankName: null, accountHolder: null }, "EG")).toBe(false);
  });
});

describe("configuring a bank transfer method", () => {
  it("stores the bank name, account holder and account number as separate fields", async () => {
    const t = await tenant("bank-cfg-1");
    const saved = await upsertOfflineMethod(t.id, { ...bank, payToDetail: "EG38 0019 0005 0000 0000 2631 8000 2", bankName: "  National Bank of Egypt ", accountHolder: " Roma Foods LLC " });
    expect(saved).toMatchObject({ type: "bank", payToDetail: IBAN, bankName: "National Bank of Egypt", accountHolder: "Roma Foods LLC" });
    expect((await listOfflineMethods(t.id))[0]).toMatchObject({ bankName: "National Bank of Egypt", accountHolder: "Roma Foods LLC" });
  });

  it("refuses a bank method missing any of the three", async () => {
    const t = await tenant("bank-cfg-2");
    await expect(upsertOfflineMethod(t.id, { ...bank, bankName: "" })).rejects.toThrow(InvalidPayToDetailError);
    await expect(upsertOfflineMethod(t.id, { ...bank, accountHolder: undefined })).rejects.toThrow(InvalidPayToDetailError);
    await expect(upsertOfflineMethod(t.id, { ...bank, payToDetail: "ring us" })).rejects.toThrow(InvalidPayToDetailError);
    expect(await listOfflineMethods(t.id)).toEqual([]);
  });

  it("says which bank field is wrong, in both languages", async () => {
    const t = await tenant("bank-cfg-3");
    const err = await upsertOfflineMethod(t.id, { ...bank, payToDetail: "ring us" }).catch((e: unknown) => e) as InvalidPayToDetailError;
    expect(err.messageFor("en")).toMatch(/account number or IBAN/i);
    expect(err.messageFor("ar")).toMatch(/[؀-ۿ]/);
    const missing = await upsertOfflineMethod(t.id, { ...bank, bankName: "" }).catch((e: unknown) => e) as InvalidPayToDetailError;
    expect(missing.messageFor("en")).toMatch(/bank name/i);
  });

  it("updates the fields in place and keeps them off other method types", async () => {
    const t = await tenant("bank-cfg-4");
    const saved = await upsertOfflineMethod(t.id, bank);
    const updated = await upsertOfflineMethod(t.id, { ...bank, id: saved.id, bankName: "CIB" });
    expect(updated.bankName).toBe("CIB");
    const wallet = await upsertOfflineMethod(t.id, { type: "vodafone_cash", label: "Vodafone Cash", payToDetail: "01012345678", bankName: "CIB", accountHolder: "X" });
    expect(wallet).toMatchObject({ bankName: null, accountHolder: null });
  });
});
