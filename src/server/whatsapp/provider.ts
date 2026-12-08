import type { WhatsappAccount } from "./schema";
import type { SignupNumber, SignupSelection } from "./signup-selection";

export type ListRow = { id: string; title: string; description?: string };
export type Button = { id: string; title: string };

export type OutboundMessage =
  | { kind: "text"; body: string }
  | { kind: "buttons"; body: string; buttons: Button[] }
  | { kind: "list"; body: string; button: string; rows: ListRow[] }
  /**
   * A pre-approved message template — the ONLY kind Meta accepts outside the
   * 24h customer-service window, and billed per message to the WABA's owner.
   * `bodyParams` fill the template body's positional variables ({{1}}, {{2}}…)
   * in order; the wording itself lives in the template Meta approved.
   */
  | { kind: "template"; name: string; language: string; bodyParams: string[] };

/** Meta's hard limits. Exported so the renderer and the providers agree. */
export const LIST_MAX_ROWS = 10;
export const ROW_TITLE_MAX = 24;
export const ROW_DESC_MAX = 72;
export const BUTTON_MAX = 3;
export const BUTTON_TITLE_MAX = 20;

/** Throws if `msg` would be rejected by Meta. Shared by every provider. */
export function assertSendable(msg: OutboundMessage): void {
  if (msg.kind === "list") {
    // 10 rows TOTAL across all sections — sections group, they do not add capacity.
    if (msg.rows.length > LIST_MAX_ROWS) throw new Error(`list exceeds ${LIST_MAX_ROWS} rows`);
    for (const r of msg.rows) {
      if (r.title.length > ROW_TITLE_MAX) throw new Error(`row title exceeds ${ROW_TITLE_MAX} chars: ${r.title}`);
      if (r.description && r.description.length > ROW_DESC_MAX) throw new Error(`row description exceeds ${ROW_DESC_MAX} chars`);
    }
  }
  if (msg.kind === "buttons") {
    if (msg.buttons.length > BUTTON_MAX) throw new Error(`more than ${BUTTON_MAX} buttons`);
    for (const b of msg.buttons) {
      if (b.title.length > BUTTON_TITLE_MAX) throw new Error(`button title exceeds ${BUTTON_TITLE_MAX} chars`);
    }
    const labels = new Set(msg.buttons.map((b) => b.title));
    if (labels.size !== msg.buttons.length) throw new Error("button labels must be unique");
  }
  if (msg.kind === "template") {
    if (!msg.name.trim() || !msg.language.trim()) throw new Error("template needs a name and a language");
    // Meta rejects a template send whose text parameter is empty or carries
    // newlines, tabs or 4+ consecutive spaces.
    for (const v of msg.bodyParams) {
      if (!v.trim() || /[\n\t]| {4,}/.test(v)) throw new Error("template parameter is empty or has illegal whitespace");
    }
  }
}

/**
 * What Meta says a completed Embedded Signup belongs to. Every identifier here
 * comes from a server-to-server call — never from the browser callback: a
 * client that could name its own phoneNumberId could squat or misroute another
 * tenant's number.
 *
 * Exactly one of the two token fields is set. `accessToken` is the business
 * token itself, which the linking service encrypts and stores; `tokenRef` is a
 * ready-made reference (the operator-managed `env://` path).
 */
export type ExchangeResult = {
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber: string;
  accessToken?: string;
  tokenRef?: string;
  /** Other numbers on the same business account, present only when the signup
   *  named the account but not the number. The linking service then links the
   *  one that is not connected yet, or refuses to guess. */
  alternatives?: SignupNumber[];
};

/**
 * Meta answered a call made WITH A NUMBER'S TOKEN (a send, a template listing)
 * with a non-2xx status. Carries the status and nothing else — never the token
 * or the response body. 401 means the token itself was rejected: the number
 * needs reconnecting, and retrying will not help.
 */
export class WhatsAppSendError extends Error {
  constructor(public readonly status: number, what = "send") {
    super(`WhatsApp ${what} failed: ${status}`);
    this.name = "WhatsAppSendError";
  }
}

/** A message template as Meta lists it for a business account. */
export type RemoteTemplate = {
  id: string | null; name: string; language: string; status: string;
  /** MARKETING | UTILITY | AUTHENTICATION, when Meta lists it (#229). */
  category?: string;
  /** The BODY component's text, with its {{n}} variables. */
  bodyText?: string;
};

export interface WhatsAppProvider {
  /** Returns the provider message id (wamid) of the sent message. */
  send(account: WhatsappAccount, waId: string, msg: OutboundMessage): Promise<string>;
  /**
   * The first half of Embedded Signup: exchanges the one-time `code` the
   * merchant's browser received for the business token and reads back, from
   * Meta, which business accounts and numbers it covers. `selection` is what
   * the popup told the browser the merchant picked — used only to choose AMONG
   * what the token covers. Changes nothing on Meta's side.
   */
  exchangeCode(code: string, selection?: SignupSelection): Promise<ExchangeResult>;
  /**
   * The second half: subscribes this app to the business account's webhooks so
   * inbound messages start arriving. Separate so the caller can refuse a number
   * that is already connected elsewhere BEFORE touching the account.
   */
  subscribeApp(wabaId: string, accessToken: string): Promise<void>;
  /** The business account's message templates and their review status. */
  listTemplates(account: WhatsappAccount): Promise<RemoteTemplate[]>;
}
