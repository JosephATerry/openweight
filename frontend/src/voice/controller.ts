// Voice state, independent of React so timing and failures can be tested.
//
// Hands-free mode is a loop: listen -> transcribe -> answer -> speak -> listen.
// The microphone is off from the end of a question until playback has finished,
// so the app cannot hear itself. The cost is that talking cannot interrupt it.

import { ApiError } from "../api/client";
import type { Microphone, SpeechClip, SpeechPlayer } from "./audio";
import { SpeechServiceError } from "./browserSpeech";
import { EndpointDetector } from "./endpointing";

export type VoicePhase =
  | "idle" | "starting" | "recording" | "listening"
  | "transcribing" | "answering" | "speaking";

export interface VoiceTimings {
  transcribeMs?: number;
  answerMs?: number;
  synthesizeMs?: number;
  /** Hands-free only: end of recording to the start of playback. */
  totalMs?: number;
}

export interface VoiceState {
  phase: VoicePhase;
  conversation: boolean;
  /** Hands-free: speech has been detected in the current turn. */
  hearing: boolean;
  notice: string | null;
  error: string | null;
  timings: VoiceTimings;
}

export interface VoiceDependencies {
  openMicrophone: (onLost: () => void) => Promise<Microphone>;
  player: SpeechPlayer;
  transcribe: (clip: SpeechClip, signal: AbortSignal) => Promise<{ text: string }>;
  synthesize: (text: string, signal: AbortSignal) => Promise<SpeechClip>;
  isHidden: () => boolean;
  now: () => number;
}

export interface VoiceHandlers {
  /** Manual mode: show the transcript for review before it is sent. */
  onTranscript: (text: string) => void;
  /** Hands-free mode: submit the question and return the validated answer. */
  ask: (question: string, signal: AbortSignal) => Promise<string>;
}

export const TICK_MS = 50;
export const ECHO_GUARD_MS = 400;
export const MAX_MANUAL_RECORDING_MS = 55_000;
export const MAX_FAILURES = 3;
const RESTART_QUIET_CLIP_MS = 10_000;

const IDLE: VoiceState = {
  phase: "idle", conversation: false, hearing: false, notice: null, error: null, timings: {},
};

const HIDDEN = "Voice stopped because this tab was hidden.";

function aborted(): DOMException {
  return new DOMException("Voice stopped", "AbortError");
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(aborted()); return; }
    const cancel = () => { clearTimeout(timer); reject(aborted()); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/** Stop waiting as soon as the user stops, even if the browser is slow. */
function interruptible<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(aborted());
    if (signal.aborted) cancel();
    signal.addEventListener("abort", cancel, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

export function describeVoiceError(reason: unknown): string {
  if (reason instanceof DOMException) {
    if (reason.name === "NotAllowedError") {
      return "Microphone access is blocked. Allow it in your browser's site settings, or type your question.";
    }
    if (reason.name === "NotFoundError") return "No microphone was found. You can still type your question.";
    if (reason.name === "NotReadableError") return "The microphone is being used by another application.";
  }
  if (reason instanceof SpeechServiceError) {
    if (reason.code === "not-allowed" || reason.code === "service-not-allowed") {
      return "Your browser blocked speech recognition. Allow the microphone in its site settings, or type your question.";
    }
    if (reason.code === "network") return "Your browser could not reach its speech recognition service. You can still type your question.";
    if (reason.code === "audio-capture") return "The microphone could not be used. You can still type your question.";
    if (reason.code === "playback") return "Your browser could not read the answer aloud. The written answer is still available.";
    return "Your browser's speech recognition stopped working. Try current Chrome, Edge, or Safari, or type your question.";
  }
  if (reason instanceof ApiError) {
    if (reason.status === 429) return "The demo is receiving several requests. Please wait a moment and try again.";
    if (reason.code === "no_speech") return "No speech was heard. Try again, a little closer to the microphone.";
    if (reason.code === "invalid_audio" || reason.code === "audio_too_large") {
      return "That recording could not be used. Keep questions under a minute.";
    }
    if (reason.code === "voice_unavailable") return "Local speech processing is unavailable.";
    if (reason.code === "voice_timeout") return "Speaking the answer took too long. The written answer is still available.";
    if (reason.status === 0) return "The service could not be reached.";
  }
  return "Something went wrong with voice. The written workflow still works.";
}

export class VoiceController {
  private state = IDLE;
  private readonly listeners = new Set<() => void>();
  private readonly dependencies: VoiceDependencies;
  private handlers: VoiceHandlers | null = null;
  private run: AbortController | null = null;
  private speech: AbortController | null = null;
  private finishManual: (() => void) | null = null;

  constructor(dependencies: VoiceDependencies) {
    this.dependencies = dependencies;
  }

  readonly getState = (): VoiceState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  setHandlers(handlers: VoiceHandlers): void {
    this.handlers = handlers;
  }

  recordTimings(timings: VoiceTimings): void {
    this.update({ timings: { ...this.state.timings, ...timings } });
  }

  /** Record until finishRecording(), then hand over an editable transcript. */
  startRecording(): Promise<void> {
    return this.exclusive(false, async (signal) => {
      const microphone = await this.open(signal);
      try {
        const finished = new Promise<void>((resolve) => { this.finishManual = resolve; });
        microphone.startClip(true);
        this.update({ phase: "recording" });
        const startedAt = this.dependencies.now();
        let done = false;
        void finished.then(() => { done = true; });
        while (!done && this.dependencies.now() - startedAt < MAX_MANUAL_RECORDING_MS) {
          if (this.dependencies.isHidden()) { this.update({ notice: HIDDEN }); return; }
          microphone.poll?.(this.dependencies.now());
          await delay(TICK_MS, signal);
        }
        this.update({ phase: "transcribing" });
        const audio = await interruptible(microphone.finishClip(), signal);
        microphone.setEnabled(false);
        this.handlers?.onTranscript(await this.transcribe(audio, signal));
      } finally {
        this.finishManual = null;
        microphone.close();
      }
    });
  }

  finishRecording(): void {
    this.finishManual?.();
  }

  /** Speak an answer that is already on screen. */
  speak(answer: string): Promise<void> {
    return this.exclusive(false, (signal) => this.say(answer, signal));
  }

  startConversation(): Promise<void> {
    return this.exclusive(true, async (signal) => {
      const microphone = await this.open(signal);
      let failures = 0;
      try {
        while (!signal.aborted) {
          const heard = await this.listen(microphone, signal);
          if (heard === "idle") {
            this.update({ notice: "Conversation ended because nobody was speaking." });
            return;
          }
          if (heard === "hidden") { this.update({ notice: HIDDEN }); return; }
          const endedAt = this.dependencies.now();
          this.update({ phase: "transcribing", hearing: false });
          const audio = await interruptible(microphone.finishClip(), signal);
          microphone.setEnabled(false);
          try {
            await this.answerAloud(audio, endedAt, signal);
            failures = 0;
          } catch (reason) {
            if (signal.aborted) throw reason;
            failures += 1;
            if (failures >= MAX_FAILURES) throw reason;
            this.update({ notice: describeVoiceError(reason) });
          }
          // Let the last of the loudspeaker sound die away first.
          await delay(ECHO_GUARD_MS, signal);
          microphone.setEnabled(true);
        }
      } finally {
        microphone.close();
      }
    });
  }

  /** Silence the current answer. A conversation goes back to listening. */
  stopSpeaking(): void {
    this.speech?.abort();
    this.dependencies.player.stop();
  }

  /** Stop everything and release the microphone. */
  stop(): void {
    this.run?.abort();
    this.stopSpeaking();
  }

  private update(change: Partial<VoiceState>): void {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((listener) => listener());
  }

  private async exclusive(
    conversation: boolean,
    work: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (this.run) return;
    const run = new AbortController();
    this.run = run;
    this.update({
      ...IDLE, phase: "starting", conversation,
      // Keep a manual turn's earlier timings while its answer is spoken.
      timings: this.state.timings,
    });
    try {
      await work(run.signal);
    } catch (reason) {
      const lost = run.signal.reason as unknown;
      if (!run.signal.aborted) this.update({ error: describeVoiceError(reason) });
      else if (typeof lost === "string") this.update({ error: lost });
    } finally {
      this.run = null;
      this.update({ phase: "idle", conversation: false, hearing: false });
    }
  }

  private async open(signal: AbortSignal): Promise<Microphone> {
    const microphone = await this.dependencies.openMicrophone(() => {
      this.run?.abort("The microphone was disconnected.");
    });
    // Stop may have been pressed while the permission prompt was open.
    if (signal.aborted) { microphone.close(); throw aborted(); }
    return microphone;
  }

  private async listen(
    microphone: Microphone,
    signal: AbortSignal,
  ): Promise<"finished" | "idle" | "hidden"> {
    const { now, isHidden } = this.dependencies;
    const detector = new EndpointDetector(now());
    // Recording starts before speech does, so the first word is not cut off.
    microphone.startClip();
    let clipStartedAt = now();
    this.update({ phase: "listening", hearing: false });
    while (true) {
      await delay(TICK_MS, signal);
      if (isHidden()) return "hidden";
      const decision = microphone.poll
        ? microphone.poll(now()) : detector.update(microphone.level(), now());
      if (decision === "finished" || decision === "idle") return decision;
      const hearing = decision === "speaking";
      if (hearing !== this.state.hearing) this.update({ hearing });
      if (!microphone.poll && !hearing && now() - clipStartedAt >= RESTART_QUIET_CLIP_MS) {
        microphone.startClip();
        clipStartedAt = now();
      }
    }
  }

  private async transcribe(audio: SpeechClip, signal: AbortSignal): Promise<string> {
    const startedAt = this.dependencies.now();
    this.update({ phase: "transcribing", hearing: false, notice: null, timings: {} });
    const { text } = await this.dependencies.transcribe(audio, signal);
    if (signal.aborted) throw aborted();
    // The browser transcribes while you speak, so it has no separate delay.
    if (typeof audio !== "string") {
      this.update({ timings: { transcribeMs: this.dependencies.now() - startedAt } });
    }
    return text;
  }

  private async answerAloud(audio: SpeechClip, endedAt: number, signal: AbortSignal): Promise<void> {
    const question = await this.transcribe(audio, signal);
    this.update({ phase: "answering" });
    if (!this.handlers) throw new Error("Voice is not connected");
    const answer = await this.handlers.ask(question, signal);
    if (signal.aborted) throw aborted();
    await this.say(answer, signal, () => {
      this.recordTimings({ totalMs: this.dependencies.now() - endedAt });
    });
  }

  private async say(text: string, signal: AbortSignal, onStart?: () => void): Promise<void> {
    const speech = new AbortController();
    const cancel = () => speech.abort();
    signal.addEventListener("abort", cancel, { once: true });
    this.speech = speech;
    this.update({ phase: "speaking" });
    const startedAt = this.dependencies.now();
    try {
      const audio = await this.dependencies.synthesize(text, speech.signal);
      if (speech.signal.aborted) return;
      if (typeof audio !== "string") {
        this.recordTimings({ synthesizeMs: this.dependencies.now() - startedAt });
      }
      await this.dependencies.player.play(audio, () => onStart?.());
    } catch (reason) {
      if (!speech.signal.aborted) throw reason;
    } finally {
      signal.removeEventListener("abort", cancel);
      this.speech = null;
    }
  }
}
