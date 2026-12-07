import type { LoyaltyRules } from "@/lib/loyalty";
import type { AdjustInput } from "@/server/loyalty/service";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const int = (f: FormData, k: string) => (str(f, k) === "" ? NaN : Number(str(f, k)));

/** The settings form → rules. Range checks are the service's (`updateLoyaltyProgram`). */
export function parseLoyaltySettingsForm(f: FormData): LoyaltyRules {
  return {
    creditEnabled: f.get("creditEnabled") === "on",
    pointsEnabled: f.get("pointsEnabled") === "on",
    earnPoints: int(f, "earnPoints"),
    earnPerAmount: str(f, "earnPerAmount"),
    pointValue: str(f, "pointValue"),
    minRedeemPoints: int(f, "minRedeemPoints"),
    maxRedeemPercent: int(f, "maxRedeemPercent"),
    expiryMonths: int(f, "expiryMonths"),
    tillSpendEnabled: f.get("tillSpendEnabled") === "on",
    tillSpendLimit: str(f, "tillSpendLimit"),
  };
}

/** The adjustment form → input. `direction` decides the sign; the amount is always typed positive. */
export function parseAdjustForm(f: FormData): AdjustInput {
  const currency = str(f, "currency") === "points" ? "points" : "credit";
  const magnitude = Number(str(f, "amount"));
  const sign = str(f, "direction") === "deduct" ? -1 : 1;
  return { phone: str(f, "phone"), currency, amount: Number.isFinite(magnitude) ? sign * Math.abs(magnitude) : NaN, reason: str(f, "reason") };
}
