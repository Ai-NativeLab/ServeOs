"use client";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CopyLinkButton } from "@/components/dashboard/CopyLinkButton";

/** Makes a cart-restore link for this missed order, to send the shopper by hand (G5, #228). */
export function RestoreLinkButton({ action }: { action: () => Promise<{ url: string } | { error: string }> }) {
  const [url, setUrl] = useState<string | null>(null);
  const [pending, start] = useTransition();
  if (url) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="max-w-md truncate font-mono text-xs" dir="ltr" data-testid="restore-link">{url}</span>
        <CopyLinkButton value={url} />
      </div>
    );
  }
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() => start(async () => {
        const r = await action();
        if ("error" in r) toast.error(r.error);
        else setUrl(r.url);
      })}
    >
      Get cart link
    </Button>
  );
}
