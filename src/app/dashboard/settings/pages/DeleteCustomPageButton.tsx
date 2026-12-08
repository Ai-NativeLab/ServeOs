"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { deleteCustomPageAction } from "./actions";

export function DeleteCustomPageButton({ id }: { id: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      type="button" variant="ghost" className="text-destructive" disabled={pending}
      onClick={() => {
        if (!window.confirm("Delete this page? Shoppers will no longer find it, and this cannot be undone.")) return;
        startTransition(async () => {
          const res = await deleteCustomPageAction(id);
          if ("error" in res) toast.error(res.error);
          else router.push("/dashboard/settings/pages");
        });
      }}
    >
      Delete page
    </Button>
  );
}
