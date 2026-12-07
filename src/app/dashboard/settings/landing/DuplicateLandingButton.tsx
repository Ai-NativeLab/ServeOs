"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { duplicateLandingAction } from "./actions";

export function DuplicateLandingButton({ id }: { id: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      type="button" size="sm" variant="ghost" disabled={pending}
      onClick={() => startTransition(async () => {
        const res = await duplicateLandingAction(id);
        if ("error" in res) toast.error(res.error);
        else router.push(`/dashboard/settings/landing/${res.id}`);
      })}
    >
      Duplicate
    </Button>
  );
}
