// Thin wrappers around browser audio. All decisions live in controller.ts.

import type { EndpointDecision } from "./endpointing";

/** A recording from the local engines, or text from the browser's own. */
export type SpeechClip = Blob | string;

export interface Microphone {
  /** Continuous clips run until finished, however long the speaker pauses. */
  startClip(continuous?: boolean): void;
  finishClip(): Promise<SpeechClip>;
  discardClip(): void;
  /** While disabled the browser supplies silence: nothing can be captured. */
  setEnabled(enabled: boolean): void;
  /** Current loudness as RMS, from 0 to 1. */
  level(): number;
  /** Present when the engine finds the end of speech itself. Throws if it failed. */
  poll?(now: number): EndpointDecision;
  close(): void;
}

export interface SpeechPlayer {
  /** Resolves when playback ends or is stopped. */
  play(clip: SpeechClip, onStart: () => void): Promise<void>;
  stop(): void;
}

const RECORDING_TYPES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"];

export function voiceSupported(): boolean {
  return Boolean(globalThis.navigator?.mediaDevices?.getUserMedia)
    && "MediaRecorder" in globalThis && "AudioContext" in globalThis;
}

export async function openMicrophone(onLost: () => void): Promise<Microphone> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const context = new AudioContext();
  await context.resume();
  const analyser = context.createAnalyser();
  analyser.fftSize = 2_048;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const mimeType = RECORDING_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
  let recorder: MediaRecorder | null = null;
  let chunks: Blob[] = [];
  stream.getAudioTracks().forEach((track) => track.addEventListener("ended", onLost));

  function discardClip() {
    const current = recorder;
    recorder = null;
    if (current && current.state !== "inactive") current.stop();
  }

  return {
    startClip() {
      discardClip();
      const parts: Blob[] = [];
      chunks = parts;
      recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorder.addEventListener("dataavailable", (event) => { parts.push(event.data); });
      recorder.start();
    },
    finishClip() {
      const current = recorder;
      const parts = chunks;
      recorder = null;
      return new Promise((resolve, reject) => {
        if (!current || current.state === "inactive") {
          reject(new Error("Nothing is being recorded"));
          return;
        }
        current.addEventListener("stop", () => resolve(new Blob(parts, { type: current.mimeType })));
        current.addEventListener("error", () => reject(new Error("Recording failed")));
        current.stop();
      });
    },
    discardClip,
    setEnabled(enabled) {
      stream.getAudioTracks().forEach((track) => { track.enabled = enabled; });
    },
    level() {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return Math.sqrt(sum / samples.length);
    },
    close() {
      discardClip();
      stream.getTracks().forEach((track) => {
        track.removeEventListener("ended", onLost);
        track.stop();
      });
      void context.close();
    },
  };
}

export function createSpeechPlayer(): SpeechPlayer {
  let finish: (() => void) | null = null;
  return {
    play(clip, onStart) {
      finish?.();
      if (typeof clip === "string") return Promise.reject(new Error("Nothing to play"));
      return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(clip);
        const element = new Audio(url);
        // Each clip settles itself once: a late event from an earlier clip
        // must not end the one now playing.
        let settled = false;
        const settle = (complete: () => void) => {
          if (settled) return;
          settled = true;
          if (finish === stopThis) finish = null;
          element.pause();
          URL.revokeObjectURL(url);
          complete();
        };
        const stopThis = () => settle(resolve);
        finish = stopThis;
        element.addEventListener("playing", onStart, { once: true });
        element.addEventListener("ended", () => settle(resolve));
        element.addEventListener("error", () => settle(() => reject(new Error("Playback failed"))));
        element.play().catch((reason: unknown) => settle(() => reject(reason)));
      });
    },
    stop() { finish?.(); },
  };
}
