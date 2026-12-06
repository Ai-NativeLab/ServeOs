/**
 * The new-order chime: two short rising tones, synthesised with Web Audio so
 * there is no audio file to ship, cache or fail to load. Shared by the web
 * dashboard and the POS renderer (`@shared/alert-sound`).
 *
 * Browsers start an AudioContext suspended until the user has interacted with
 * the page. `unlock()` is therefore wired to the first pointer/key event by
 * the callers; before that, `play()` resolves false rather than throwing — a
 * silent miss the visual alert still covers.
 */

type AudioContextLike = {
  state: string;
  currentTime: number;
  destination: unknown;
  resume(): Promise<void>;
  createOscillator(): {
    type: string;
    frequency: { setValueAtTime(value: number, time: number): void };
    connect(node: unknown): unknown;
    start(time: number): void;
    stop(time: number): void;
  };
  createGain(): {
    gain: {
      setValueAtTime(value: number, time: number): void;
      linearRampToValueAtTime(value: number, time: number): void;
      exponentialRampToValueAtTime(value: number, time: number): void;
    };
    connect(node: unknown): unknown;
  };
};

/** [frequency Hz, start offset s, duration s] */
const NOTES: [number, number, number][] = [[880, 0, 0.18], [1174.66, 0.2, 0.32]];
const PEAK_GAIN = 0.35;

export type Chime = {
  /** Call from a user gesture; makes later `play()` calls audible. */
  unlock(): Promise<void>;
  /** Resolves true when the chime was scheduled, false when it could not be
   *  (no Web Audio, or the context is still locked). Never rejects. */
  play(): Promise<boolean>;
};

export function createChime(makeContext: () => AudioContextLike | null = defaultContext): Chime {
  let ctx: AudioContextLike | null | undefined;
  const context = () => {
    if (ctx === undefined) {
      try { ctx = makeContext(); } catch { ctx = null; }
    }
    return ctx;
  };

  return {
    async unlock() {
      try { await context()?.resume(); } catch { /* still locked — play() reports it */ }
    },
    async play() {
      const c = context();
      if (!c) return false;
      try {
        if (c.state !== "running") await c.resume();
        if (c.state !== "running") return false;
        for (const [frequency, offset, duration] of NOTES) {
          const start = c.currentTime + offset;
          const osc = c.createOscillator();
          const gain = c.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(frequency, start);
          // A short attack and an exponential tail: a bell, not a buzzer.
          gain.gain.setValueAtTime(0.0001, start);
          gain.gain.linearRampToValueAtTime(PEAK_GAIN, start + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
          osc.connect(gain);
          gain.connect(c.destination);
          osc.start(start);
          osc.stop(start + duration + 0.02);
        }
        return true;
      } catch {
        return false;
      }
    },
  };
}

function defaultContext(): AudioContextLike | null {
  const g = globalThis as unknown as { AudioContext?: new () => AudioContextLike; webkitAudioContext?: new () => AudioContextLike };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  return Ctor ? new Ctor() : null;
}
