import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api/client";
import { MAX_MANUAL_RECORDING_MS, VoiceController } from "../voice/controller";
import type { VoiceHandlers, VoicePhase } from "../voice/controller";
import { DEFAULT_ENDPOINT_OPTIONS, EndpointDetector } from "../voice/endpointing";

const QUIET = 0.003;
const LOUD = 0.12;

function feed(detector: EndpointDetector, from: number, forMs: number, level: (at: number) => number) {
  let decision = "";
  for (let at = from; at < from + forMs; at += 50) decision = detector.update(level(at), at);
  return decision;
}

describe("end-of-speech detection", () => {
  it("waits for speech, tolerates a pause, then finishes after silence", () => {
    const detector = new EndpointDetector(0);
    expect(feed(detector, 0, 1_000, () => QUIET)).toBe("waiting");
    expect(feed(detector, 1_000, 1_000, () => LOUD)).toBe("speaking");
    expect(feed(detector, 2_000, 800, () => QUIET)).toBe("speaking");
    expect(feed(detector, 2_800, 500, () => LOUD)).toBe("speaking");
    expect(feed(detector, 3_300, 1_300, () => QUIET)).toBe("finished");
  });

  it("ignores a click and adapts to a noisy room", () => {
    const detector = new EndpointDetector(0);
    expect(feed(detector, 0, 1_000, () => 0.018)).toBe("waiting");
    expect(feed(detector, 1_000, 100, () => LOUD)).toBe("waiting");
    expect(feed(detector, 1_100, 500, () => 0.018)).toBe("waiting");
    expect(feed(detector, 1_600, 400, () => LOUD)).toBe("speaking");
  });

  it("gives up when nobody speaks and caps endless sound", () => {
    const { idleTimeoutMs, maximumSpeechMs } = DEFAULT_ENDPOINT_OPTIONS;
    expect(feed(new EndpointDetector(0), 0, idleTimeoutMs + 50, () => QUIET)).toBe("idle");
    const noisy = new EndpointDetector(0);
    feed(noisy, 0, 500, () => QUIET);
    expect(feed(noisy, 500, maximumSpeechMs + 50, () => LOUD)).toBe("finished");
  });
});

function setup() {
  let level = QUIET;
  let hidden = false;
  let lose = () => {};
  let finishPlayback = () => {};
  const log: string[] = [];
  const microphone = {
    startClip: vi.fn(() => { log.push("clip"); }),
    finishClip: vi.fn(async () => new Blob(["audio"], { type: "audio/webm" })),
    discardClip: vi.fn(),
    setEnabled: vi.fn((enabled: boolean) => { log.push(enabled ? "mic on" : "mic off"); }),
    level: () => level,
    close: vi.fn(() => { log.push("mic closed"); }),
  };
  const openMicrophone = vi.fn(async (onLost: () => void) => { lose = onLost; return microphone; });
  const player = {
    play: vi.fn((_: Blob, onStart: () => void) => new Promise<void>((resolve) => {
      log.push("play");
      onStart();
      finishPlayback = () => { log.push("play end"); resolve(); };
    })),
    stop: vi.fn(() => finishPlayback()),
  };
  const transcribe = vi.fn(async () => ({
    request_id: "r", text: "Who approves it?", audio_seconds: 2, speech_seconds: 1, transcription_ms: 5,
  }));
  const synthesize = vi.fn(async () => new Blob(["wav"]));
  const ask = vi.fn<VoiceHandlers["ask"]>(async () => "The owner approves.");
  const onTranscript = vi.fn();
  const controller = new VoiceController({
    openMicrophone, player, transcribe, synthesize, isHidden: () => hidden, now: () => Date.now(),
  });
  controller.setHandlers({ ask, onTranscript });
  const phases: VoicePhase[] = [];
  controller.subscribe(() => {
    const { phase } = controller.getState();
    if (phases.at(-1) !== phase) phases.push(phase);
  });
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return {
    controller, microphone, openMicrophone, player, transcribe, synthesize, ask, onTranscript, log, phases, wait,
    hide: () => { hidden = true; },
    loseMicrophone: () => lose(),
    finishPlayback: () => finishPlayback(),
    sayQuestion: async () => {
      await wait(500);
      level = LOUD;
      await wait(1_000);
      level = QUIET;
      await wait(1_300);
    },
  };
}

describe("voice controller", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("runs two hands-free turns without any clicks", async () => {
    const voice = setup();
    void voice.controller.startConversation();
    await voice.sayQuestion();

    expect(voice.ask).toHaveBeenCalledWith("Who approves it?", expect.any(AbortSignal));
    expect(voice.synthesize).toHaveBeenCalledWith("The owner approves.", expect.any(AbortSignal));
    expect(voice.controller.getState().phase).toBe("speaking");
    expect(voice.controller.getState().timings.totalMs).toBeGreaterThanOrEqual(0);
    voice.finishPlayback();
    await voice.sayQuestion();

    expect(voice.ask).toHaveBeenCalledTimes(2);
    expect(voice.openMicrophone).toHaveBeenCalledTimes(1);
    expect(voice.phases.slice(0, 6)).toEqual([
      "starting", "listening", "transcribing", "answering", "speaking", "listening",
    ]);
    voice.controller.stop();
    await voice.wait(100);
    expect(voice.controller.getState()).toMatchObject({ phase: "idle", conversation: false, error: null });
    expect(voice.microphone.close).toHaveBeenCalledTimes(1);
  });

  it("keeps the microphone off until after its own speech has finished", async () => {
    const voice = setup();
    void voice.controller.startConversation();
    await voice.sayQuestion();
    await voice.wait(20_000);
    expect(voice.log).toEqual(["clip", "mic off", "play"]);

    voice.finishPlayback();
    await voice.wait(300);
    expect(voice.log.at(-1)).toBe("play end");
    await voice.wait(200);
    expect(voice.log.slice(-2)).toEqual(["mic on", "clip"]);
    voice.controller.stop();
    await voice.wait(100);
  });

  it("returns to listening when an answer is stopped", async () => {
    const voice = setup();
    void voice.controller.startConversation();
    await voice.sayQuestion();
    voice.controller.stopSpeaking();
    await voice.wait(600);
    expect(voice.controller.getState()).toMatchObject({ phase: "listening", conversation: true, error: null });
    voice.controller.stop();
    await voice.wait(100);
  });

  it("cancels the pending answer and speaks nothing when ended early", async () => {
    const voice = setup();
    let signal: AbortSignal | undefined;
    voice.ask.mockImplementation((_question, current) => new Promise((_, reject) => {
      signal = current;
      current.addEventListener("abort", () => reject(new DOMException("x", "AbortError")));
    }));
    void voice.controller.startConversation();
    await voice.sayQuestion();
    expect(voice.controller.getState().phase).toBe("answering");
    voice.controller.stop();
    await voice.wait(100);

    expect(signal?.aborted).toBe(true);
    expect(voice.synthesize).not.toHaveBeenCalled();
    expect(voice.controller.getState()).toMatchObject({ phase: "idle", error: null });
  });

  it("recovers from unclear audio but ends after repeated failures", async () => {
    const voice = setup();
    voice.transcribe.mockRejectedValue(new ApiError(422, "no_speech", "x"));
    void voice.controller.startConversation();
    await voice.sayQuestion();
    expect(voice.controller.getState()).toMatchObject({
      conversation: true, notice: expect.stringContaining("No speech was heard") as string,
    });
    await voice.wait(500);
    await voice.sayQuestion();
    await voice.wait(500);
    await voice.sayQuestion();

    expect(voice.controller.getState()).toMatchObject({
      phase: "idle", error: expect.stringContaining("No speech was heard") as string,
    });
    expect(voice.ask).not.toHaveBeenCalled();
    expect(voice.microphone.close).toHaveBeenCalledTimes(1);
  });

  it("ends when idle, hidden, or disconnected, and always frees the microphone", async () => {
    const idle = setup();
    void idle.controller.startConversation();
    await idle.wait(46_000);
    expect(idle.controller.getState()).toMatchObject({ phase: "idle", notice: expect.stringContaining("nobody") as string });
    // Quiet clips restart so one recording can never exceed the server limit.
    expect(idle.microphone.startClip.mock.calls.length).toBeGreaterThan(3);
    expect(idle.transcribe).not.toHaveBeenCalled();

    const hidden = setup();
    void hidden.controller.startConversation();
    await hidden.wait(200);
    hidden.hide();
    await hidden.wait(100);
    expect(hidden.controller.getState()).toMatchObject({ phase: "idle", notice: expect.stringContaining("hidden") as string });

    const lost = setup();
    void lost.controller.startConversation();
    await lost.wait(200);
    lost.loseMicrophone();
    await lost.wait(100);
    expect(lost.controller.getState()).toMatchObject({ phase: "idle", error: "The microphone was disconnected." });
    for (const voice of [idle, hidden, lost]) expect(voice.microphone.close).toHaveBeenCalledTimes(1);
  });

  it("explains a blocked microphone", async () => {
    const voice = setup();
    voice.openMicrophone.mockRejectedValue(new DOMException("x", "NotAllowedError"));
    await voice.controller.startRecording();
    expect(voice.controller.getState()).toMatchObject({
      phase: "idle", error: expect.stringContaining("Microphone access is blocked") as string,
    });
  });

  it("closes a microphone granted after the user cancelled", async () => {
    const voice = setup();
    let grant = () => {};
    voice.openMicrophone.mockImplementation(() => new Promise((resolve) => { grant = () => resolve(voice.microphone); }));
    const run = voice.controller.startRecording();
    voice.controller.stop();
    grant();
    await run;
    expect(voice.microphone.close).toHaveBeenCalledTimes(1);
    expect(voice.microphone.startClip).not.toHaveBeenCalled();
  });

  it("hands a manual transcript over for review without sending it", async () => {
    const voice = setup();
    void voice.controller.startRecording();
    await voice.wait(1_000);
    voice.controller.finishRecording();
    await voice.wait(100);
    expect(voice.onTranscript).toHaveBeenCalledWith("Who approves it?");
    expect(voice.ask).not.toHaveBeenCalled();

    void voice.controller.startRecording();
    await voice.wait(MAX_MANUAL_RECORDING_MS + 200);
    expect(voice.onTranscript).toHaveBeenCalledTimes(2);
  });
});
