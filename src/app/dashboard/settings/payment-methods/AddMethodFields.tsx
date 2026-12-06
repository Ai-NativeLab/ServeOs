"use client";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ORDER_METHOD_TYPES, ORDER_METHOD_LABELS, type OrderMethodType } from "./method-types";
import { BankFields } from "./BankFields";

const selectClass =
  "h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The type-dependent half of the "Add payment method" form. A bank transfer is
 * three structured fields (bank, account holder, account number / IBAN); every
 * other method is one pay-to detail. Client-side only so the fields can follow
 * the type select — the server action validates whatever is posted.
 */
export function AddMethodFields({ hints }: { hints: Record<OrderMethodType, string> }) {
  const [type, setType] = useState<OrderMethodType>(ORDER_METHOD_TYPES[0]);
  return (
    <>
      <div className="grid md:grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="type">Type</Label>
          <select id="type" name="type" value={type} onChange={(e) => setType(e.target.value as OrderMethodType)} className={selectClass}>
            {ORDER_METHOD_TYPES.map((t) => (
              <option key={t} value={t}>{ORDER_METHOD_LABELS[t]}</option>
            ))}
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="label">Label</Label>
          <Input id="label" name="label" required placeholder={`e.g. ${ORDER_METHOD_LABELS[type]}`} />
        </div>
      </div>
      {type === "bank" ? (
        <BankFields idPrefix="new" hint={hints.bank} />
      ) : (
        <div className="grid gap-1.5 max-w-sm">
          <Label htmlFor="payToDetail">Pay-to detail</Label>
          <Input id="payToDetail" name="payToDetail" required placeholder={hints[type] || "Phone number / address"} />
        </div>
      )}
    </>
  );
}
