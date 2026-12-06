"use client";
import { useState } from "react";
import { Lock } from "lucide-react";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { addOrderNoteAction } from "./actions";

export type OrderNoteView = { id: string; authorName: string; body: string; createdAtLabel: string };

/**
 * Staff-only notes. The label says so on purpose: the customer's own note sits
 * in the card above, and the two must never be confused by whoever is typing.
 */
export function OrderNotes({ orderId, notes }: { orderId: string; notes: OrderNoteView[] }) {
  // Remounting the form is how the textarea is cleared after a save: ToastForm
  // owns the <form>, and a fresh key is simpler than threading a ref through it.
  const [formKey, setFormKey] = useState(0);
  return (
    <Card className="p-5 mb-4">
      <h2 className="eyebrow text-primary mb-1 flex items-center gap-1.5">
        <Lock className="size-3.5" strokeWidth={1.5} /> Staff notes
      </h2>
      <p className="text-xs text-muted-foreground mb-3">
        Only your team sees these. They are never shown to the customer, on a receipt or on a printed invoice.
      </p>
      {notes.length === 0 ? (
        <p className="text-sm text-muted-foreground mb-3">No notes yet.</p>
      ) : (
        <ul className="space-y-2 mb-3" aria-label="Staff notes">
          {notes.map((n) => (
            <li key={n.id} className="rounded-lg border border-border bg-background p-3 text-sm">
              <p className="whitespace-pre-wrap break-words text-ink">{n.body}</p>
              <p className="mt-1 text-xs text-muted-foreground">{n.authorName} · {n.createdAtLabel}</p>
            </li>
          ))}
        </ul>
      )}
      <ToastForm
        key={formKey}
        action={addOrderNoteAction.bind(null, orderId)}
        successMessage="Note added"
        className="space-y-2"
        onSuccess={() => setFormKey((k) => k + 1)}
      >
        <Textarea name="body" required maxLength={2000} rows={2} placeholder="Add a note for your team" aria-label="New staff note" />
        <SubmitButton variant="outline" size="sm">Add note</SubmitButton>
      </ToastForm>
    </Card>
  );
}
