import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * The three facts a shopper needs to make a bank transfer, as three fields —
 * not one free-text box, which invited "IBAN: ask at the till".
 */
export function BankFields({
  idPrefix, hint, bankName, accountHolder, accountNumber,
}: {
  idPrefix: string;
  hint: string;
  bankName?: string | null;
  accountHolder?: string | null;
  accountNumber?: string | null;
}) {
  return (
    <div className="grid md:grid-cols-3 gap-3">
      <div className="grid gap-1.5">
        <Label htmlFor={`bankName-${idPrefix}`}>Bank name</Label>
        <Input id={`bankName-${idPrefix}`} name="bankName" required defaultValue={bankName ?? ""} placeholder="e.g. National Bank of Egypt" />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`accountHolder-${idPrefix}`}>Account holder</Label>
        <Input id={`accountHolder-${idPrefix}`} name="accountHolder" required defaultValue={accountHolder ?? ""} placeholder="Name on the account" />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`payToDetail-${idPrefix}`}>Account number or IBAN</Label>
        <Input id={`payToDetail-${idPrefix}`} name="payToDetail" required defaultValue={accountNumber ?? ""} placeholder={hint} autoComplete="off" />
      </div>
    </div>
  );
}
