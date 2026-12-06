"use client";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { setCustomerStatusAction } from "./actions";

/** Disable (with confirmation) or re-enable a registered customer. */
export function CustomerStatusForm({ customerId, name, status }: {
  customerId: string; name: string; status: "active" | "disabled";
}) {
  const submit = (next: "active" | "disabled") => async () => {
    const formData = new FormData();
    formData.set("customerId", customerId);
    formData.set("status", next);
    return (await setCustomerStatusAction(formData)) ?? undefined;
  };

  return status === "active" ? (
    <ConfirmActionButton
      action={submit("disabled")}
      label="Disable account"
      title={`Disable ${name}'s account?`}
      description="They will be signed out everywhere and will not be able to sign in or reset their password until you enable the account again. Their order history is kept, and they can still order as a guest."
      confirmLabel="Disable account"
      successMessage="Account disabled"
      size="sm"
    />
  ) : (
    <ConfirmActionButton
      action={submit("active")}
      label="Enable account"
      title={`Enable ${name}'s account?`}
      description="They will be able to sign in again with their existing password."
      confirmLabel="Enable account"
      variant="outline"
      successMessage="Account enabled"
      size="sm"
    />
  );
}
