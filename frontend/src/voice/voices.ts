// Which of the browser's voices reads answers aloud, and how fast.
//
// Browsers do not report voice quality, so it is judged from the name. Voices
// also load late and differ by browser, so nothing here assumes one exists.

const STORAGE_KEY = "openweight.speech-voice";
const LATE_VOICE_CHECKS_MS = [250, 1_000, 3_000];
const READY_TIMEOUT_MS = 1_500;

const NATURAL = /\b(natural|neural|premium|enhanced|siri)\b/i;
const GOOGLE = /^google\b/i;
// Clear adult voices to try first within a quality level.
const FAVOURED = /\b(ava|aria|jenny|emma|andrew|samantha|zira)\b/i;
// macOS sound effects and synthetic characters, and a child's voice in Edge.
const UNSUITABLE = /\b(albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|fred|junior|kathy|ralph|eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley|ana|espeak)\b/i;

export type VoiceQuality = "natural" | "enhanced" | "standard";

export function voiceQuality(voice: SpeechSynthesisVoice): VoiceQuality {
  if (NATURAL.test(voice.name)) return "natural";
  return GOOGLE.test(voice.name) ? "enhanced" : "standard";
}

function score(voice: SpeechSynthesisVoice): number {
  const quality = { natural: 100, enhanced: 60, standard: 20 }[voiceQuality(voice)];
  return quality
    - (UNSUITABLE.test(voice.name) ? 90 : 0)
    + (/^en[-_]US$/i.test(voice.lang) ? 8 : 0)
    // At equal quality, prefer the voice that needs no network.
    + (voice.localService ? 5 : 0)
    + (FAVOURED.test(voice.name) ? 4 : 0)
    + (voice.default ? 1 : 0);
}

/** English voices, best first. */
export function rankVoices(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  return voices
    .filter((voice) => /^en([-_]|$)/i.test(voice.lang))
    .sort((left, right) => score(right) - score(left) || left.name.localeCompare(right.name));
}

/** Older voices blur words at full speed; natural voices are paced already. */
export function speakingRate(voice: SpeechSynthesisVoice | null): number {
  return voice && voiceQuality(voice) !== "standard" ? 1 : 0.95;
}

/** "Microsoft Ava Online (Natural) - English (United States)" -> "Ava (US)" */
export function voiceLabel(voice: SpeechSynthesisVoice): string {
  const name = voice.name
    .replace(/\s+-\s+English.*$/i, "")
    .replace(/^Microsoft\s+/i, "")
    .replace(/\s+Online\b/i, "")
    .replace(/\s*\((natural|premium|enhanced)\)/i, "")
    .trim();
  const region = /[-_]([A-Za-z]{2})$/.exec(voice.lang)?.[1]?.toUpperCase();
  return region && !/english/i.test(name) ? `${name} (${region})` : name;
}

export interface VoiceChoices {
  voices: readonly SpeechSynthesisVoice[];
  /** The saved choice, or null for automatic. */
  chosen: string | null;
  /** The voice that will be used; null leaves it to the browser. */
  active: SpeechSynthesisVoice | null;
}

// Storage can be blocked. The choice then lasts until the page closes.
function readChoice(): string | null {
  try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
}
function saveChoice(voiceURI: string | null): void {
  try {
    if (voiceURI) localStorage.setItem(STORAGE_KEY, voiceURI);
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* keep the choice in memory only */ }
}

export class VoiceCatalog {
  private readonly listeners = new Set<() => void>();
  private state: VoiceChoices = { voices: [], chosen: readChoice(), active: null };
  private watching = false;

  readonly getState = (): VoiceChoices => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.watch();
    return () => { this.listeners.delete(listener); };
  };

  choose(voiceURI: string | null): void {
    saveChoice(voiceURI);
    this.state = { ...this.state, chosen: voiceURI };
    this.refresh();
  }

  /** The voice to use now, waiting briefly for a browser still loading them. */
  async ready(): Promise<SpeechSynthesisVoice | null> {
    this.watch();
    if (!this.state.voices.length) {
      await new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timer); this.listeners.delete(check); resolve(); };
        const check = () => { if (this.state.voices.length) finish(); };
        const timer = setTimeout(finish, READY_TIMEOUT_MS);
        this.listeners.add(check);
      });
    }
    return this.state.active;
  }

  /** The best voice that works without the online service. */
  fallback(): SpeechSynthesisVoice | null {
    return this.state.voices.find((voice) => voice.localService) ?? null;
  }

  private watch(): void {
    if (this.watching || !("speechSynthesis" in globalThis)) return;
    this.watching = true;
    // Some Safari versions lack the event, so look again a few times as well.
    speechSynthesis.addEventListener?.("voiceschanged", () => this.refresh());
    LATE_VOICE_CHECKS_MS.forEach((ms) => setTimeout(() => this.refresh(), ms));
    this.refresh();
  }

  private refresh(): void {
    const voices = "speechSynthesis" in globalThis ? rankVoices(speechSynthesis.getVoices()) : [];
    const { chosen } = this.state;
    // A saved voice may be missing in this browser; use the best one meanwhile.
    const active = voices.find((voice) => voice.voiceURI === chosen) ?? voices[0] ?? null;
    this.state = { voices, chosen, active };
    [...this.listeners].forEach((listener) => listener());
  }
}
