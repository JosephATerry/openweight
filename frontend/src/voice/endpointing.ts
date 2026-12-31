// Decides when a speaker has started and finished, from microphone loudness.
// This is simple energy-based voice activity detection: it cannot tell speech
// from other loud sounds, so the server's speech model makes the final call.

export interface EndpointOptions {
  /** Loudness (RMS, 0-1) always treated as quiet, whatever the room. */
  minimumThreshold: number;
  /** Speech must be this many times louder than the room. */
  noiseMultiplier: number;
  /** Ignore sounds shorter than this, such as a click. */
  minimumSpeechMs: number;
  /** Silence that ends a question. Longer allows pauses but feels slower. */
  endSilenceMs: number;
  /** Stop a question that never goes quiet, for example in a noisy room. */
  maximumSpeechMs: number;
  /** Give up when nobody speaks. */
  idleTimeoutMs: number;
}

export const DEFAULT_ENDPOINT_OPTIONS: EndpointOptions = {
  minimumThreshold: 0.012,
  noiseMultiplier: 3,
  minimumSpeechMs: 150,
  endSilenceMs: 1_200,
  maximumSpeechMs: 40_000,
  idleTimeoutMs: 45_000,
};

const NOISE_WINDOW_MS = 3_000;
const MAXIMUM_NOISE_FLOOR = 0.02;

export type EndpointDecision = "waiting" | "speaking" | "finished" | "idle";

export class EndpointDetector {
  private readonly options: EndpointOptions;
  private readonly startedAt: number;
  private recent: Array<{ at: number; level: number }> = [];
  private loudSince: number | null = null;
  private speechStartedAt: number | null = null;
  private lastLoudAt = 0;

  constructor(now: number, options: EndpointOptions = DEFAULT_ENDPOINT_OPTIONS) {
    this.startedAt = now;
    this.options = options;
  }

  update(level: number, now: number): EndpointDecision {
    const { options } = this;
    // The quietest recent moment approximates room noise, even mid-sentence,
    // because speech always contains short gaps.
    this.recent.push({ at: now, level });
    this.recent = this.recent.filter((item) => now - item.at <= NOISE_WINDOW_MS);
    const floor = Math.min(MAXIMUM_NOISE_FLOOR, ...this.recent.map((item) => item.level));
    const threshold = Math.max(options.minimumThreshold, floor * options.noiseMultiplier);
    const loud = level >= threshold;

    if (this.speechStartedAt === null) {
      if (!loud) {
        this.loudSince = null;
        return now - this.startedAt >= options.idleTimeoutMs ? "idle" : "waiting";
      }
      this.loudSince ??= now;
      if (now - this.loudSince < options.minimumSpeechMs) return "waiting";
      this.speechStartedAt = this.loudSince;
    }

    if (loud) this.lastLoudAt = now;
    if (
      now - this.lastLoudAt >= options.endSilenceMs ||
      now - this.speechStartedAt >= options.maximumSpeechMs
    ) return "finished";
    return "speaking";
  }
}
