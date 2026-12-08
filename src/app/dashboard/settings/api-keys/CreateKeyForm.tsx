"use client";
import { useActionState } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createApiKeyAction, type OneTimeSecret as Result } from "./actions";
import { OneTimeSecret } from "./OneTimeSecret";

export function CreateKeyForm({ scopes }: { scopes: { value: string; description: string }[] }) {
  const [state, formAction, pending] = useActionState<Result, FormData>(async (_prev, fd) => {
    try { return await createApiKeyAction(fd); } catch (err) { unstable_rethrow(err); return { error: "Something went wrong. Please try again." }; }
  }, undefined);
  if (state && "error" in state) toast.error(state.error);

  return (
    <div>
      <form action={formAction} className="grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="name">Name</Label>
          <Input id="name" name="name" required maxLength={60} placeholder="e.g. ERP sync" />
        </div>
        <fieldset className="grid gap-2">
          <legend className="text-sm font-medium mb-1">Scopes</legend>
          {scopes.map((s) => (
            <label key={s.value} className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="scopes" value={s.value} className="mt-1" />
              <span><code className="font-mono text-xs">{s.value}</code> — <span className="text-muted-foreground">{s.description}</span></span>
            </label>
          ))}
        </fieldset>
        <Button type="submit" disabled={pending} className="w-fit">{pending ? "Creating…" : "Create key"}</Button>
      </form>
      {state && "secret" in state && (
        <OneTimeSecret
          label={`New key "${state.name}"`}
          secret={state.secret}
          note="Copy it now. This is the only time the full key is shown; ServeOS stores only a hash."
        />
      )}
    </div>
  );
}
