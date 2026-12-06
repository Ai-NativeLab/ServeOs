import { assertSendable, type ExchangeResult, type OutboundMessage, type WhatsAppProvider } from "./provider";
import type { WhatsappAccount } from "./schema";

export class FakeWhatsAppProvider implements WhatsAppProvider {
  public sent: { waId: string; msg: OutboundMessage }[] = [];
  /** Every signup code that was exchanged, in order. */
  public exchanged: string[] = [];
  private exchanges = new Map<string, ExchangeResult>();
  private n = 0;

  async send(_account: WhatsappAccount, waId: string, msg: OutboundMessage): Promise<string> {
    assertSendable(msg);
    this.sent.push({ waId, msg });
    return `wamid.fake.${this.n++}`;
  }

  /** Scripts what "Meta" returns for a signup code. An unscripted code is
   *  refused, as an expired or invented one would be. */
  onExchange(code: string, result: ExchangeResult): void {
    this.exchanges.set(code, result);
  }

  async exchangeCode(code: string): Promise<ExchangeResult> {
    const result = this.exchanges.get(code);
    if (!result) throw new Error("WhatsApp code exchange failed: 400");
    this.exchanged.push(code);
    return result;
  }
}
