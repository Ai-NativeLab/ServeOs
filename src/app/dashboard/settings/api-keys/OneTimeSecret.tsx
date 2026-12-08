"use client";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

/** The only place a full secret is ever rendered; it lives in client state and is gone on reload. */
export function OneTimeSecret({ label, secret, note }: { label: string; secret: string; note: string }) {
  return (
    <div className="mt-5 rounded-lg border border-primary/40 bg-primary/5 p-4">
      <p className="eyebrow text-primary mb-2">{label}</p>
      <div className="flex items-center gap-2">
        <code className="flex-1 break-all rounded bg-background px-2 py-1.5 font-mono text-xs">{secret}</code>
        <Button
          type="button" size="sm" variant="outline"
          onClick={() => navigator.clipboard.writeText(secret).then(() => toast.success("Copied"), () => toast.error("Copy failed"))}
        >
          Copy
        </Button>
      </div>
      <p className="text-xs text-muted-foreground mt-2">{note}</p>
    </div>
  );
}
