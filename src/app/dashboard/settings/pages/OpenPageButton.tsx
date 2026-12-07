"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { openPageAction } from "./actions";

/** Opens the home page or a policy page in the editor, creating it on first use. */
export function OpenPageButton({ target, label }: { target: string; label: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={pending}
      data-testid={`open-page-${target}`}
      onClick={() =>
        startTransition(async () => {
          const res = await openPageAction(target);
          if ("error" in res) toast.error(res.error);
          else router.push(`/dashboard/settings/pages/${res.id}`);
        })
      }
    >
      {label}
    </Button>
  );
}
