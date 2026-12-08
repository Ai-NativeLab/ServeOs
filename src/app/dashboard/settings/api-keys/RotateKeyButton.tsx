"use client";
import { useState, useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { rotateApiKeyAction } from "./actions";
import { OneTimeSecret } from "./OneTimeSecret";

export function RotateKeyButton({ keyId, name }: { keyId: string; name: string }) {
  const [pending, start] = useTransition();
  const [secret, setSecret] = useState<string | null>(null);
  return (
    <div className="inline-block text-left">
      <Button
        size="sm" variant="ghost" disabled={pending}
        onClick={() => {
          if (!confirm(`Rotate "${name}"? The current key stops working immediately.`)) return;
          start(async () => {
            try {
              const r = await rotateApiKeyAction(keyId);
              if (r && "error" in r) toast.error(r.error);
              else if (r) setSecret(r.secret);
            } catch (err) { unstable_rethrow(err); toast.error("Something went wrong."); }
          });
        }}
      >
        Rotate
      </Button>
      {secret && <OneTimeSecret label={`Rotated key "${name}"`} secret={secret} note="Copy it now; it will not be shown again." />}
    </div>
  );
}
