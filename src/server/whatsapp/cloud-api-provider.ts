import { assertSendable, WhatsAppSendError, type ExchangeResult, type OutboundMessage, type RemoteTemplate, type WhatsAppProvider } from "./provider";
import { resolveToken } from "./secrets";
import { exchangeCode, subscribeApp, listMessageTemplates, GRAPH, GRAPH_TIMEOUT_MS } from "./graph";
import type { SignupSelection } from "./signup-selection";
import type { WhatsappAccount } from "./schema";

export function toBody(waId: string, msg: OutboundMessage): Record<string, unknown> {
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to: waId };
  if (msg.kind === "text") return { ...base, type: "text", text: { body: msg.body } };
  if (msg.kind === "buttons") {
    return {
      ...base, type: "interactive",
      interactive: {
        type: "button", body: { text: msg.body },
        action: { buttons: msg.buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) },
      },
    };
  }
  if (msg.kind === "template") {
    return {
      ...base, type: "template",
      template: {
        name: msg.name,
        language: { code: msg.language },
        // `components` is only sent when the body has variables to fill.
        ...(msg.bodyParams.length > 0
          ? { components: [{ type: "body", parameters: msg.bodyParams.map((text) => ({ type: "text", text })) }] }
          : {}),
      },
    };
  }
  return {
    ...base, type: "interactive",
    interactive: {
      type: "list", body: { text: msg.body },
      action: { button: msg.button, sections: [{ title: "Options", rows: msg.rows }] },
    },
  };
}

export class CloudApiProvider implements WhatsAppProvider {
  async send(account: WhatsappAccount, waId: string, msg: OutboundMessage): Promise<string> {
    assertSendable(msg);
    const token = await resolveToken(account);
    const res = await fetch(`${GRAPH}/${account.phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(toBody(waId, msg)),
      // Bounded: the status worker holds a lease on the row it is sending, and
      // an unbounded request could outlive it.
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Never include the token or the raw response in the thrown message.
      throw new WhatsAppSendError(res.status);
    }
    const json = (await res.json()) as { messages?: { id: string }[] };
    const id = json.messages?.[0]?.id;
    if (!id) throw new Error("WhatsApp send returned no message id");
    return id;
  }

  exchangeCode(code: string, selection?: SignupSelection): Promise<ExchangeResult> {
    return exchangeCode(code, selection);
  }

  subscribeApp(wabaId: string, accessToken: string): Promise<void> {
    return subscribeApp(wabaId, accessToken);
  }

  async listTemplates(account: WhatsappAccount): Promise<RemoteTemplate[]> {
    return listMessageTemplates(account.wabaId, await resolveToken(account));
  }
}
