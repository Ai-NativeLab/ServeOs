export type InboundEvent =
  | { kind: "text"; text: string }
  | { kind: "interactive"; replyId: string }
  | { kind: "location"; lat: number; lng: number }
  | { kind: "unsupported" };

export type InboundMessage = {
  phoneNumberId: string;
  waId: string;
  profileName: string | null;
  providerMessageId: string;
  /** Meta's unix seconds. Used to drop out-of-order replays. */
  timestamp: number;
  event: InboundEvent;
};

export type StatusUpdate = { phoneNumberId: string; providerMessageId: string; status: string };

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function toEvent(m: Record<string, unknown>): InboundEvent {
  const type = m.type;
  if (type === "text") {
    const body = (m.text as { body?: string } | undefined)?.body;
    return typeof body === "string" ? { kind: "text", text: body } : { kind: "unsupported" };
  }
  if (type === "interactive") {
    const i = m.interactive as { list_reply?: { id?: string }; button_reply?: { id?: string } } | undefined;
    // Key off the stable id. Titles are localized and truncated to 24 chars.
    const id = i?.list_reply?.id ?? i?.button_reply?.id;
    return typeof id === "string" ? { kind: "interactive", replyId: id } : { kind: "unsupported" };
  }
  if (type === "location") {
    const l = m.location as { latitude?: number; longitude?: number } | undefined;
    if (typeof l?.latitude === "number" && typeof l?.longitude === "number") {
      return { kind: "location", lat: l.latitude, lng: l.longitude };
    }
    return { kind: "unsupported" };
  }
  return { kind: "unsupported" };
}

/**
 * Flattens Meta's entry[].changes[].value shape.
 *
 * A single POST may batch many entries — including entries belonging to
 * DIFFERENT tenants — so every level is iterated. Status callbacks arrive on the
 * same endpoint as customer messages and are separated here so they can never
 * reach conversation state.
 */
export function parseWebhook(payload: unknown): { messages: InboundMessage[]; statuses: StatusUpdate[] } {
  const messages: InboundMessage[] = [];
  const statuses: StatusUpdate[] = [];
  const root = (payload ?? {}) as { entry?: unknown };

  for (const entry of asArray(root.entry)) {
    for (const change of asArray((entry as { changes?: unknown }).changes)) {
      const value = (change as { value?: Record<string, unknown> }).value ?? {};
      const phoneNumberId = (value.metadata as { phone_number_id?: string } | undefined)?.phone_number_id;
      if (!phoneNumberId) continue;

      for (const s of asArray(value.statuses)) {
        const st = s as { id?: string; status?: string };
        if (st.id && st.status) statuses.push({ phoneNumberId, providerMessageId: st.id, status: st.status });
      }

      const contacts = asArray(value.contacts) as { profile?: { name?: string }; wa_id?: string }[];
      for (const raw of asArray(value.messages)) {
        const m = raw as Record<string, unknown>;
        const from = m.from as string | undefined;
        const id = m.id as string | undefined;
        if (!from || !id) continue;
        const contact = contacts.find((c) => c.wa_id === from) ?? contacts[0];
        messages.push({
          phoneNumberId,
          waId: from,
          profileName: contact?.profile?.name ?? null,
          providerMessageId: id,
          timestamp: Number(m.timestamp ?? 0),
          event: toEvent(m),
        });
      }
    }
  }
  return { messages, statuses };
}

export type TemplateUpdate = {
  wabaId: string;
  name: string;
  language: string;
  event: string;
  templateId: string | null;
  reason: string | null;
  /** The webhook entry's own time (unix seconds), when Meta supplied one. */
  at: number | null;
};

/**
 * Pulls `message_template_status_update` changes out of a webhook payload.
 *
 * Kept apart from `parseWebhook` because these have a different shape and a
 * different key: they are addressed to a WhatsApp BUSINESS ACCOUNT (the entry
 * id), carry no `metadata.phone_number_id`, and never touch a conversation.
 * The app must be subscribed to that webhook field in Meta's dashboard for any
 * to arrive.
 */
export function parseTemplateUpdates(payload: unknown): TemplateUpdate[] {
  const out: TemplateUpdate[] = [];
  const root = (payload ?? {}) as { entry?: unknown };

  for (const entry of asArray(root.entry)) {
    const wabaId = (entry as { id?: unknown }).id;
    if (typeof wabaId !== "string" && typeof wabaId !== "number") continue;
    const time = Number((entry as { time?: unknown }).time);
    const at = Number.isFinite(time) && time > 0 ? time : null;

    for (const change of asArray((entry as { changes?: unknown }).changes)) {
      const { field, value } = change as { field?: string; value?: Record<string, unknown> };
      if (field !== "message_template_status_update" || !value) continue;

      const name = value.message_template_name;
      const language = value.message_template_language;
      const event = value.event;
      if (typeof name !== "string" || typeof language !== "string" || typeof event !== "string") continue;

      const id = value.message_template_id;
      out.push({
        wabaId: String(wabaId), name, language, event,
        templateId: typeof id === "string" || typeof id === "number" ? String(id) : null,
        reason: typeof value.reason === "string" ? value.reason : null,
        at,
      });
    }
  }
  return out;
}
