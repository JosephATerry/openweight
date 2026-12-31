// Speech through the visitor's own browser, for hosted builds. It gives the
// same interface as the local engines, so controller.ts runs both unchanged.
//
// Many browsers send recognition audio to their vendor; privacy.ts says so.

import { ApiError } from "../api/client";
import type { Microphone, SpeechPlayer } from "./audio";
import type { EndpointDecision } from "./endpointing";
import { splitForSpeech, toSpeechText } from "./speechText";

// TypeScript's DOM library omits these because support varies by browser.
interface RecognitionResultEvent {
  results: ArrayLike<ArrayLike<{ transcript: string }>>;
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: RecognitionResultEvent) => void) | null;
  onspeechstart: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionConstructor = new () => Recognition;

/** `code` is the browser's own error name, or "playback" for speech output. */
export class SpeechServiceError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Browser speech failed: ${code}`);
    this.name = "SpeechServiceError";
    this.code = code;
  }
}

const END_SILENCE_MS = 2_000;
const MAXIMUM_QUESTION_MS = 40_000;
const IDLE_TIMEOUT_MS = 45_000;
const RECOGNITION_START_TIMEOUT_MS = 8_000;
const RESTART_DELAY_MS = 250;
const SHORT_SESSION_MS = 1_000;
const MAXIMUM_SHORT_SESSIONS = 5;
const FINISH_TIMEOUT_MS = 4_000;
const SPEECH_START_TIMEOUT_MS = 6_000;
const SPEECH_CHUNK_TIMEOUT_MS = 40_000;
const LANGUAGE = "en-US";

function recognitionConstructor(): RecognitionConstructor | undefined {
  const scope = globalThis as {
    SpeechRecognition?: RecognitionConstructor;
    webkitSpeechRecognition?: RecognitionConstructor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
}

export function browserSpeechSupported(): boolean {
  return Boolean(recognitionConstructor())
    && Boolean(globalThis.navigator?.mediaDevices?.getUserMedia)
    && "speechSynthesis" in globalThis && "SpeechSynthesisUtterance" in globalThis;
}

const joined = (...parts: string[]) => parts.map((part) => part.trim()).filter(Boolean).join(" ");

/** One question. A browser may end recognition early, so it can span sessions. */
class SpokenQuestion {
  failure: string | null = null;
  private readonly earlier: string[] = [];
  private current = "";
  private session: Recognition | null = null;
  private hearing = false;
  private responding = false;
  private firstTextAt: number | null = null;
  private lastTextAt = 0;
  private sessionStartedAt = 0;
  private sessionEndedAt = 0;
  private shortSessions = 0;
  private closed = false;
  private onEnded: (() => void) | null = null;
  private readonly startedAt: number;
  private readonly continuous: boolean;
  private readonly now: () => number;

  constructor(continuous: boolean, now: () => number) {
    this.continuous = continuous;
    this.now = now;
    this.startedAt = now();
    this.begin();
  }

  text(): string {
    return joined(...this.earlier, this.current);
  }

  poll(now: number): EndpointDecision {
    if (this.failure) throw new SpeechServiceError(this.failure);
    // Some browsers accept start() but have no speech service behind it.
    if (this.session && !this.responding && now - this.sessionStartedAt >= RECOGNITION_START_TIMEOUT_MS) {
      throw new SpeechServiceError("unstable");
    }
    const text = this.text();
    if (text && !this.continuous && (!this.session || now - this.lastTextAt >= END_SILENCE_MS)) return "finished";
    if (this.firstTextAt !== null && now - this.firstTextAt >= MAXIMUM_QUESTION_MS) return "finished";
    if (!text && now - this.startedAt >= IDLE_TIMEOUT_MS) return "idle";
    // Browsers stop recognition after a few quiet seconds; keep listening.
    if (!this.session && now - this.sessionEndedAt >= RESTART_DELAY_MS) this.begin();
    return text || this.hearing ? "speaking" : "waiting";
  }

  async finish(): Promise<string> {
    const { session } = this;
    if (session) {
      // The last words often arrive only after stop().
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, FINISH_TIMEOUT_MS);
        this.onEnded = () => { clearTimeout(timer); resolve(); };
        session.stop();
      });
    }
    const text = this.text();
    this.close();
    if (!text && this.failure) throw new SpeechServiceError(this.failure);
    return text;
  }

  close(): void {
    this.closed = true;
    this.session?.abort();
    this.session = null;
    this.onEnded?.();
  }

  private begin(): void {
    const Constructor = recognitionConstructor();
    if (!Constructor) { this.failure = "unsupported"; return; }
    const session = new Constructor();
    session.lang = LANGUAGE;
    session.continuous = this.continuous;
    session.interimResults = true;
    session.onstart = () => { this.responding = true; };
    session.onspeechstart = () => { this.hearing = true; };
    session.onresult = (event) => {
      if (this.closed || this.session !== session) return;
      this.current = joined(...Array.from(event.results, (result) => result[0]?.transcript ?? ""));
      if (!this.current) return;
      this.lastTextAt = this.now();
      this.firstTextAt ??= this.lastTextAt;
    };
    session.onerror = ({ error }) => {
      // Silence and our own abort are normal.
      if (this.session === session && error !== "no-speech" && error !== "aborted") this.failure = error;
    };
    session.onend = () => {
      if (this.session !== session) return;
      this.session = null;
      this.hearing = false;
      this.sessionEndedAt = this.now();
      this.shortSessions = !this.current && this.sessionEndedAt - this.sessionStartedAt < SHORT_SESSION_MS
        ? this.shortSessions + 1 : 0;
      if (this.shortSessions >= MAXIMUM_SHORT_SESSIONS) this.failure ??= "unstable";
      this.earlier.push(this.current);
      this.current = "";
      this.onEnded?.();
    };
    this.session = session;
    this.responding = false;
    this.sessionStartedAt = this.now();
    try {
      session.start();
    } catch {
      this.session = null;
      this.failure = "unstable";
    }
  }
}

/** Ask for permission first, so refusals and missing devices are reported clearly. */
export async function openBrowserRecognition(
  now: () => number = () => performance.now(),
): Promise<Microphone> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  // Recognition opens the microphone itself; holding it twice fails on phones.
  stream.getTracks().forEach((track) => track.stop());
  let question: SpokenQuestion | null = null;

  function discardClip() {
    question?.close();
    question = null;
  }

  return {
    startClip(continuous = false) {
      discardClip();
      question = new SpokenQuestion(continuous, now);
    },
    async finishClip() {
      if (!question) throw new SpeechServiceError("unstable");
      const text = await question.finish();
      question = null;
      return text;
    },
    discardClip,
    // Recognition runs only during a clip, so the microphone is already off.
    setEnabled(enabled) { if (!enabled) discardClip(); },
    level: () => 0,
    poll: (at) => (question ? question.poll(at) : "waiting"),
    close: discardClip,
  };
}

export async function browserTranscript(clip: Blob | string): Promise<{ text: string }> {
  if (typeof clip !== "string" || !clip.trim()) throw new ApiError(422, "no_speech", "No speech was heard.");
  return { text: clip.trim().slice(0, 4_000) };
}

/** Prefer an English voice on the device, which needs no network. */
export function chooseVoice(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const english = voices.filter((voice) => /^en([-_]|$)/i.test(voice.lang));
  const local = english.filter((voice) => voice.localService);
  const candidates = local.length ? local : english;
  return candidates.find((voice) => voice.default)
    ?? candidates.find((voice) => /^en[-_]US$/i.test(voice.lang))
    ?? candidates[0] ?? null;
}

function loadVoices(): Promise<readonly SpeechSynthesisVoice[]> {
  const available = speechSynthesis.getVoices();
  if (available.length) return Promise.resolve(available);
  return new Promise((resolve) => {
    // Chrome fills the list after the first request.
    const finish = () => {
      clearTimeout(timer);
      speechSynthesis.removeEventListener("voiceschanged", finish);
      resolve(speechSynthesis.getVoices());
    };
    const timer = setTimeout(finish, 1_000);
    speechSynthesis.addEventListener("voiceschanged", finish);
  });
}

export function createBrowserSpeechPlayer(): SpeechPlayer {
  let finish: (() => void) | null = null;
  return {
    play(clip, onStart) {
      finish?.();
      return new Promise((resolve, reject) => {
        const chunks = typeof clip === "string" ? splitForSpeech(toSpeechText(clip)) : [];
        let settled = false;
        let started = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (complete: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (finish === stopThis) finish = null;
          speechSynthesis.cancel();
          complete();
        };
        const fail = () => settle(() => reject(new SpeechServiceError("playback")));
        const stopThis = () => settle(resolve);
        finish = stopThis;
        // Some browsers never report an end, which would stall a conversation.
        const expectWithin = (ms: number) => { clearTimeout(timer); timer = setTimeout(fail, ms); };

        // Short pieces, one at a time: Chrome can cut off long utterances.
        const speakFrom = (index: number, voice: SpeechSynthesisVoice | null) => {
          if (settled) return;
          const chunk = chunks[index];
          if (chunk === undefined) { settle(resolve); return; }
          const utterance = new SpeechSynthesisUtterance(chunk);
          utterance.lang = voice?.lang ?? LANGUAGE;
          utterance.voice = voice;
          utterance.onstart = () => {
            if (settled) return;
            expectWithin(SPEECH_CHUNK_TIMEOUT_MS);
            if (!started) { started = true; onStart(); }
          };
          utterance.onend = () => speakFrom(index + 1, voice);
          utterance.onerror = fail;
          expectWithin(SPEECH_START_TIMEOUT_MS);
          speechSynthesis.speak(utterance);
        };
        speechSynthesis.cancel();
        void loadVoices().then((voices) => speakFrom(0, chooseVoice(voices)));
      });
    },
    stop() { finish?.(); },
  };
}
