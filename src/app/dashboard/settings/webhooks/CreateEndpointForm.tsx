"use client";
import { useActionState } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createWebhookEndpointAction, type CreatedEndpoint } from "./actions";
import { OneTimeSecret } from "../api-keys/OneTimeSecret";

export function CreateEndpointForm({ events }: { events: string[] }) {
  const [state, formAction, pending] = useActionState<CreatedEndpoint, FormData>(async (_prev, fd) => {
    try { return await createWebhookEndpointAction(fd); } catch (err) { unstable_rethrow(err); return { error: "Something went wrong. Please try again." }; }
  }, undefined);
  if (state && "error" in state) toast.error(state.error);

  return (
    <div>
      <form action={formAction} className="grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="url">Endpoint URL (https)</Label>
          <Input id="url" name="url" type="url" required placeholder="https://example.com/serveos-webhooks" />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="description">Description (optional)</Label>
          <Input id="description" name="description" maxLength={200} />
        </div>
        <fieldset className="grid gap-2">
          <legend className="text-sm font-medium mb-1">Events</legend>
          {events.map((e) => (
            <label key={e} className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="events" value={e} /> <code className="font-mono text-xs">{e}</code>
            </label>
          ))}
        </fieldset>
        <Button type="submit" disabled={pending} className="w-fit">{pending ? "Adding…" : "Add endpoint"}</Button>
      </form>
      {state && "secret" in state && (
        <OneTimeSecret
          label="Signing secret"
          secret={state.secret}
          note="Use it to verify the ServeOS-Signature header. Copy it now; it will not be shown again."
        />
      )}
    </div>
  );
}
