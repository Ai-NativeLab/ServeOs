import type { TenantEvent, TenantEventType, TenantRealtimeConfig } from "./realtime";

export type HubConnection = { close(): void };

/** Opens the one socket for a topic. `getToken` is read again whenever the
 *  transport re-authenticates, so it always sees the newest token. */
export type HubConnect = (
  config: TenantRealtimeConfig,
  getToken: () => string,
  onEvent: (event: TenantEvent) => void,
  onStatus: (live: boolean) => void,
) => HubConnection;

type Subscriber = {
  types: ReadonlySet<TenantEventType>;
  onEvent: (event: TenantEvent) => void;
  onStatus: (live: boolean) => void;
};

type Topic = { connection: HubConnection; subscribers: Set<Subscriber>; token: string; live: boolean };

/**
 * One Realtime connection per topic per tab, however many components listen.
 *
 * The dashboard shell listens for new orders on every page, and the orders,
 * payments and inventory pages listen for their own refreshes. Without this,
 * each would open its own socket — two per tab against a connection budget
 * that is counted per socket (docs/references/realtime.md). Subscribers join
 * and leave; the connection exists exactly while someone is listening.
 */
export function createRealtimeHub(connect: HubConnect) {
  const topics = new Map<string, Topic>();

  // Subscribers are unrelated components sharing one socket. One of them
  // throwing must cost only itself: without this, a bug in a page's refresh
  // handler would silence the shell's new-order alert on the same event.
  function isolated(what: string, run: () => void): void {
    try {
      run();
    } catch (e) {
      console.error(`[realtime] a subscriber threw while handling ${what}`, e);
    }
  }

  function join(
    config: TenantRealtimeConfig,
    types: readonly TenantEventType[],
    onEvent: (event: TenantEvent) => void,
    onStatus: (live: boolean) => void,
  ): () => void {
    const subscriber: Subscriber = { types: new Set(types), onEvent, onStatus };
    let topic = topics.get(config.topic);
    if (!topic) {
      const created: Topic = { connection: { close() {} }, subscribers: new Set(), token: config.token, live: false };
      topics.set(config.topic, created);
      created.connection = connect(
        config,
        () => created.token,
        (event) => {
          for (const s of [...created.subscribers]) {
            if (s.types.has(event.type)) isolated(event.type, () => s.onEvent(event));
          }
        },
        (live) => {
          created.live = live;
          for (const s of [...created.subscribers]) isolated("a status change", () => s.onStatus(live));
        },
      );
      topic = created;
    } else {
      // A later mount carries a later-minted token; hand it to the transport
      // so a re-join after the old one expires can succeed.
      topic.token = config.token;
      if (topic.live) isolated("a status change", () => onStatus(true));
    }
    topic.subscribers.add(subscriber);

    const joined = topic;
    return () => {
      joined.subscribers.delete(subscriber);
      if (joined.subscribers.size > 0) return;
      // Both halves of teardown live in close(): a socket left open by an
      // unmounted page still counts against the connection budget.
      joined.connection.close();
      if (topics.get(config.topic) === joined) topics.delete(config.topic);
    };
  }

  return { join };
}
