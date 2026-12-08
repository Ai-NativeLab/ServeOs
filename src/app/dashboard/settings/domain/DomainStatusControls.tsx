"use client";
import { useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { DomainStatus } from "@/server/domains/schema";
import { refreshDomainAction } from "./actions";

const POLL_MS = 30_000;
/** Statuses that are expected to move on their own once DNS propagates. */
const SETTLING: DomainStatus[] = ["pending", "verified", "misconfigured"];

/**
 * "Check now", plus a quiet re-check every 30 s while the page is open and the
 * domain is still settling. The server throttles provider rounds, so neither
 * can hammer the provider.
 */
export function DomainStatusControls({ status }: { status: DomainStatus }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (!SETTLING.includes(status)) return;
    const id = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void refreshDomainAction().then(() => router.refresh());
    }, POLL_MS);
    return () => clearInterval(id);
  }, [status, router]);

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          const res = await refreshDomainAction();
          if ("error" in res) toast.error(res.error);
          router.refresh();
        })
      }
    >
      <RefreshCw className={`size-4 ${pending ? "animate-spin" : ""}`} />
      {pending ? "Checking…" : "Check now"}
    </Button>
  );
}
