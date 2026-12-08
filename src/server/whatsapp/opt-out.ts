import { and, eq } from "drizzle-orm";
import type { db } from "@/db/client";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { withdrawConsent } from "@/server/messaging/consent";
import { whatsappOptOuts } from "./schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The customer's own off switch for proactive messages.
 *
 * Exact-match keywords, English and Arabic — a lookup table, like the chat's
 * other escape words, never an interpretation of free text. "stop" opts the
 * number out for THIS store; "start" opts it back in. Until then nothing
 * proactive is queued or sent to it, whatever an individual order's opt-in
 * says.
 */
const STOP_WORDS = new Set([
  "stop", "stop all", "unsubscribe",
  "إيقاف", "ايقاف", "توقف", "إلغاء الاشتراك", "الغاء الاشتراك",
]);
const START_WORDS = new Set(["start", "subscribe", "ابدأ", "اشتراك"]);

export const OPT_OUT_REPLY = "You won't get order updates from us on WhatsApp any more. Reply START if you change your mind.";
export const OPT_IN_REPLY = "Order updates on WhatsApp are back on.";

function normalise(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

export async function isOptedOut(tx: Tx, tenantId: string, waId: string): Promise<boolean> {
  const [row] = await tx.select({ id: whatsappOptOuts.id }).from(whatsappOptOuts)
    .where(and(eq(whatsappOptOuts.tenantId, tenantId), eq(whatsappOptOuts.waId, waId))).limit(1);
  return Boolean(row);
}

/**
 * Applies a stop/start keyword from an inbound text, on the caller's tenant tx.
 *
 *   stopped  — the message WAS a stop word. `reply` is set only the first time:
 *              an opted-out customer who says stop again is not answered again.
 *   resumed  — a start word lifted an opt-out; `reply` confirms it.
 *   null     — not a keyword (or "start" from someone who was never opted out).
 */
export async function applyOptOutKeyword(
  tx: Tx, tenantId: string, waId: string, text: string,
): Promise<{ kind: "stopped" | "resumed"; reply: string | null } | null> {
  const word = normalise(text);

  if (STOP_WORDS.has(word)) {
    // #229: STOP also withdraws WhatsApp MARKETING consent, so a later START
    // brings back order updates only — offers need a fresh checkout opt-in.
    await withdrawConsent(tx, tenantId, "whatsapp", waId, "whatsapp_stop");
    const inserted = await tx.insert(whatsappOptOuts).values({ tenantId, waId })
      .onConflictDoNothing({ target: [whatsappOptOuts.tenantId, whatsappOptOuts.waId] })
      .returning({ id: whatsappOptOuts.id });
    if (inserted.length === 0) return { kind: "stopped", reply: null };
    await recordAuditEvent(
      { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
      {
        action: "whatsapp.opt_out_recorded", entityType: "whatsapp_contact", entityId: waId,
        summary: `${waId} opted out of WhatsApp order updates`, metadata: { waId }, actorType: "customer",
      },
      tx,
    );
    return { kind: "stopped", reply: OPT_OUT_REPLY };
  }

  if (START_WORDS.has(word)) {
    const removed = await tx.delete(whatsappOptOuts)
      .where(and(eq(whatsappOptOuts.tenantId, tenantId), eq(whatsappOptOuts.waId, waId)))
      .returning({ id: whatsappOptOuts.id });
    if (removed.length === 0) return null;
    await recordAuditEvent(
      { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
      {
        action: "whatsapp.opt_out_cleared", entityType: "whatsapp_contact", entityId: waId,
        summary: `${waId} opted back in to WhatsApp order updates`, metadata: { waId }, actorType: "customer",
      },
      tx,
    );
    return { kind: "resumed", reply: OPT_IN_REPLY };
  }

  return null;
}
