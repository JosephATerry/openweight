// Chooses where speech is processed. This is fixed when the site is built.

import { api } from "../api/client";
import { createSpeechPlayer, openMicrophone, voiceSupported } from "./audio";
import {
  browserSpeechSupported, browserTranscript, createBrowserSpeechPlayer, openBrowserRecognition,
} from "./browserSpeech";
import { VoiceController } from "./controller";
import type { VoiceDependencies } from "./controller";
import { VoiceCatalog } from "./voices";

/** local: the OpenWeight server's own engines. browser: the visitor's browser. */
export type VoiceMode = "local" | "browser";

export interface VoiceEngine {
  mode: VoiceMode;
  controller: VoiceController;
  supported: boolean;
  /** Browser mode only: the voices a visitor can choose from. */
  catalog?: VoiceCatalog;
}

export function createVoiceEngine(): VoiceEngine | null {
  const mode = import.meta.env.VITE_VOICE_MODE;
  const shared = { isHidden: () => document.hidden, now: () => performance.now() };
  const engine = (name: VoiceMode, supported: boolean, dependencies: VoiceDependencies): VoiceEngine => (
    { mode: name, supported, controller: new VoiceController(dependencies) }
  );
  if (mode === "local") {
    return engine(mode, voiceSupported(), {
      ...shared,
      openMicrophone,
      player: createSpeechPlayer(),
      transcribe: (clip, signal) => api.transcribe(clip as Blob, signal),
      synthesize: api.synthesize,
    });
  }
  if (mode === "browser") {
    const catalog = new VoiceCatalog();
    const browser = engine(mode, browserSpeechSupported(), {
      ...shared,
      openMicrophone: () => openBrowserRecognition(),
      player: createBrowserSpeechPlayer(catalog),
      transcribe: browserTranscript,
      synthesize: async (text) => text,
    });
    return { ...browser, catalog };
  }
  return null;
}
