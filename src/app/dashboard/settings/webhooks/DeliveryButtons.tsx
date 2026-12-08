"use client";
import { useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { DeliveryOutcome } from "./actions";

/** A button that runs a delivery action and toasts the receiver's answer. */
export function DeliveryActionButton({ action, label }: { action: () => Promise<DeliveryOutcome>; label: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      size="sm" variant="outline" disabled={pending}
      onClick={() => start(async () => {
        try {
          const r = await action();
          if (r.ok) toast.success(r.message); else toast.error(r.message);
        } catch (err) { unstable_rethrow(err); toast.error("Something went wrong."); }
      })}
    >
      {pending ? "Sending…" : label}
    </Button>
  );
}
