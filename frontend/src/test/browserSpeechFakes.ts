import { vi } from "vitest";

/** Stands in for the browser's recognition service, one instance per session. */
export class FakeRecognition {
  static sessions: FakeRecognition[] = [];
  static responds = true;
  lang = "";
  continuous = false;
  interimResults = false;
  onresult: ((event: { results: Array<Array<{ transcript: string }>> }) => void) | null = null;
  onstart: (() => void) | null = null;
  onspeechstart: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  active = false;

  start() {
    this.active = true;
    FakeRecognition.sessions.push(this);
    if (FakeRecognition.responds) this.onstart?.();
  }
  stop() { this.end(); }
  abort() { this.end(); }
  hear(...phrases: string[]) { this.onresult?.({ results: phrases.map((transcript) => [{ transcript }]) }); }
  fail(error: string) { this.onerror?.({ error }); this.end(); }
  end() { if (this.active) { this.active = false; this.onend?.(); } }
}

export class FakeUtterance {
  lang = "";
  voice: SpeechSynthesisVoice | null = null;
  rate = 1;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly text: string;
  constructor(text: string) { this.text = text; }
}

export function voice(name: string, lang: string, localService: boolean, isDefault = false): SpeechSynthesisVoice {
  return { name, lang, localService, default: isDefault, voiceURI: name };
}

export function installBrowserSpeech(voices = [voice("Device", "en-GB", true), voice("Cloud (Natural)", "en-US", false)]) {
  FakeRecognition.sessions = [];
  FakeRecognition.responds = true;
  const spoken: string[] = [];
  const queue: FakeUtterance[] = [];
  const stopTrack = vi.fn();
  const output = {
    getVoices: vi.fn(() => voices),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    cancel: vi.fn(),
    speak: vi.fn((utterance: FakeUtterance) => {
      spoken.push(utterance.text);
      queue.push(utterance);
      utterance.onstart?.();
    }),
  };
  vi.stubGlobal("SpeechRecognition", FakeRecognition);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  vi.stubGlobal("speechSynthesis", output);
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as object, {
    mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })) },
  }));
  return { sessions: FakeRecognition.sessions, spoken, queue, output, stopTrack };
}
