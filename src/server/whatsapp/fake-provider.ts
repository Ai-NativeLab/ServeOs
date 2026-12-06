import { assertSendable, type ExchangeResult, type OutboundMessage, type RemoteTemplate, type WhatsAppProvider } from "./provider";
import { selectSignupNumber, type SignupAssets, type SignupSelection } from "./signup-selection";
import type { WhatsappAccount } from "./schema";

export class FakeWhatsAppProvider implements WhatsAppProvider {
  public sent: { waId: string; msg: OutboundMessage; from?: string }[] = [];
  /** Every signup code that was exchanged, in order. */
  public exchanged: string[] = [];
  /** Every business account the app was subscribed to, in order. */
  public subscribed: string[] = [];
  /** What "Meta" lists as each business account's templates, by WABA id. */
  public templates = new Map<string, RemoteTemplate[]>();
  public failSubscribe: Error | null = null;
  public failListTemplates: Error | null = null;
  private exchanges = new Map<string, ExchangeResult>();
  private signups = new Map<string, { accessToken: string; assets: SignupAssets }>();
  private n = 0;

  async send(account: WhatsappAccount, waId: string, msg: OutboundMessage): Promise<string> {
    assertSendable(msg);
    this.sent.push({ waId, msg, from: account.phoneNumberId });
    return `wamid.fake.${this.n++}`;
  }

  /** Scripts a fixed answer for a signup code. An unscripted code is refused,
   *  as an expired or invented one would be. */
  onExchange(code: string, result: ExchangeResult): void {
    this.exchanges.set(code, result);
  }

  /** Scripts what the signup token COVERS; the selection is then resolved
   *  exactly as the real provider resolves it. */
  onSignup(code: string, signup: { accessToken: string; assets: SignupAssets }): void {
    this.signups.set(code, signup);
  }

  async exchangeCode(code: string, selection: SignupSelection = {}): Promise<ExchangeResult> {
    const signup = this.signups.get(code);
    if (signup) {
      const picked = selectSignupNumber(signup.assets, selection);
      this.exchanged.push(code);
      return { ...picked, accessToken: signup.accessToken };
    }
    const result = this.exchanges.get(code);
    if (!result) throw new Error("WhatsApp code exchange failed: 400");
    this.exchanged.push(code);
    return result;
  }

  async subscribeApp(wabaId: string): Promise<void> {
    if (this.failSubscribe) throw this.failSubscribe;
    this.subscribed.push(wabaId);
  }

  async listTemplates(account: WhatsappAccount): Promise<RemoteTemplate[]> {
    if (this.failListTemplates) throw this.failListTemplates;
    return this.templates.get(account.wabaId) ?? [];
  }
}
