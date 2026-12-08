"use client";
import { useActionState } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createWebhookEndpointAction, type CreatedEndpoint } from "./actions";
import { OneTimeSecret } from "../api-keys/OneTimeSecret";

export type EventPersonalData = { always: string[]; contact: string[] };

/**
 * Before anything is created the owner sees, per event, which customer
 * personal data it sends to the receiver, chooses whether contact details go
 * too (off by default), and must tick an acknowledgement (#262 review).
 */
export function CreateEndpointForm({ events, personalData }: { events: string[]; personalData: Record<string, EventPersonalData> }) {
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
          {events.map((e) => {
            const pd = personalData[e];
            return (
              <div key={e} className="grid gap-0.5">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="events" value={e} /> <code className="font-mono text-xs">{e}</code>
                </label>
                <p className="text-xs text-muted-foreground pl-6">
                  {pd && pd.always.length > 0
                    ? <>Customer personal data sent: {pd.always.join("; ")}. With contact details included, also: {pd.contact.join("; ")}.</>
                    : "No customer personal data."}
                </p>
              </div>
            );
          })}
        </fieldset>
        <div className="grid gap-2 rounded-md border p-3 text-sm">
          <p>
            Webhooks send this data to a server you choose, outside ServeOS. You are responsible for that receiver
            and for telling your customers their data is shared with it. Delivered event data is deleted from
            ServeOS after 30 days, and every delivery containing personal data is recorded in the audit log.
          </p>
          <label className="flex items-start gap-2">
            <input type="checkbox" name="includeCustomerContact" className="mt-1" />
            <span>Include customer contact details (name, phone, email, delivery address). Leave unticked unless the receiver needs them.</span>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" name="personalDataAcknowledged" required className="mt-1" />
            <span>I understand which customer personal data the selected events send to this endpoint.</span>
          </label>
        </div>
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
