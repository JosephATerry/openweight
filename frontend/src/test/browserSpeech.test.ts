import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  browserSpeechSupported, browserTranscript, chooseVoice, createBrowserSpeechPlayer, openBrowserRecognition,
} from "../voice/browserSpeech";
import { VoiceController } from "../voice/controller";
import type { VoiceHandlers } from "../voice/controller";
import { splitForSpeech, toSpeechText } from "../voice/speechText";
import { FakeRecognition, installBrowserSpeech, voice } from "./browserSpeechFakes";

function setup() {
  const browser = installBrowserSpeech();
  const ask = vi.fn<VoiceHandlers["ask"]>(async () => "The owner approves [EPG-ACCESS-001#1]. It is logged.");
  const onTranscript = vi.fn();
  const controller = new VoiceController({
    openMicrophone: () => openBrowserRecognition(),
    player: createBrowserSpeechPlayer(),
    transcribe: browserTranscript,
    synthesize: async (text) => text,
    isHidden: () => false,
    now: () => performance.now(),
  });
  controller.setHandlers({ ask, onTranscript });
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const live = () => browser.sessions.filter((session) => session.active);
  return { ...browser, controller, ask, onTranscript, wait, live, latest: () => browser.sessions.at(-1)! };
}

describe("browser speech", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("holds a hands-free conversation and never listens while speaking", async () => {
    const speech = setup();
    void speech.controller.startConversation();
    await speech.wait(100);
    expect(speech.stopTrack).toHaveBeenCalled(); // the permission check releases the microphone
    speech.latest().hear("who approves it");
    speech.latest().end();
    await speech.wait(100);

    expect(speech.ask).toHaveBeenCalledWith("who approves it", expect.any(AbortSignal));
    expect(speech.controller.getState().phase).toBe("speaking");
    expect(speech.live()).toHaveLength(0);
    speech.queue[0]?.onend?.();
    await speech.wait(5_000);
    expect(speech.live()).toHaveLength(0);
    speech.queue[1]?.onend?.();
    await speech.wait(600);
    expect(speech.spoken).toEqual(["The owner approves.", "It is logged."]);
    expect(speech.controller.getState().phase).toBe("listening");
    expect(speech.live()).toHaveLength(1);
    speech.controller.stop();
    await speech.wait(100);
    expect(speech.live()).toHaveLength(0);
  });

  it("finishes after a pause when the browser never ends the session", async () => {
    const speech = setup();
    void speech.controller.startConversation();
    await speech.wait(100);
    speech.latest().hear("who approves");
    await speech.wait(1_500);
    speech.latest().hear("who approves vendor access");
    await speech.wait(1_500);
    expect(speech.ask).not.toHaveBeenCalled();
    await speech.wait(700);
    expect(speech.ask).toHaveBeenCalledWith("who approves vendor access", expect.any(AbortSignal));
    speech.controller.stop();
    await speech.wait(100);
  });

  it("keeps listening through silence, then gives up", async () => {
    const speech = setup();
    void speech.controller.startConversation();
    for (let elapsed = 0; elapsed < 40_000; elapsed += 8_000) {
      await speech.wait(8_000);
      speech.latest().fail("no-speech");
    }
    await speech.wait(300);
    expect(speech.controller.getState()).toMatchObject({ phase: "listening", error: null });
    await speech.wait(6_000);
    expect(speech.controller.getState()).toMatchObject({
      phase: "idle", notice: expect.stringContaining("nobody") as string,
    });
    expect(speech.live()).toHaveLength(0);
  });

  it("joins a manual recording across sessions for review", async () => {
    const speech = setup();
    void speech.controller.startRecording();
    await speech.wait(100);
    expect(speech.latest().continuous).toBe(true);
    speech.latest().hear("who approves", "vendor access");
    speech.latest().end();
    await speech.wait(400);
    speech.latest().hear("for contractors");
    speech.controller.finishRecording();
    await speech.wait(100);
    expect(speech.onTranscript).toHaveBeenCalledWith("who approves vendor access for contractors");
    expect(speech.ask).not.toHaveBeenCalled();
    expect(speech.live()).toHaveLength(0);
  });

  it.each([
    ["network", "could not reach its speech recognition service"],
    ["not-allowed", "blocked speech recognition"],
    ["audio-capture", "microphone could not be used"],
    ["language-not-supported", "stopped working"],
  ])("explains a %s failure in both modes", async (code, message) => {
    for (const mode of ["startRecording", "startConversation"] as const) {
      const speech = setup();
      void speech.controller[mode]();
      await speech.wait(100);
      speech.latest().fail(code);
      await speech.wait(100);
      expect(speech.controller.getState()).toMatchObject({
        phase: "idle", error: expect.stringContaining(message) as string,
      });
      expect(speech.live()).toHaveLength(0);
    }
  });

  it("does not loop forever when sessions end immediately", async () => {
    const speech = setup();
    void speech.controller.startConversation();
    await speech.wait(100);
    for (let index = 0; index < 5; index += 1) { speech.latest().end(); await speech.wait(300); }
    expect(speech.controller.getState()).toMatchObject({
      phase: "idle", error: expect.stringContaining("stopped working") as string,
    });
  });

  it("does not claim to listen when recognition never starts", async () => {
    const speech = setup();
    FakeRecognition.responds = false;
    void speech.controller.startConversation();
    await speech.wait(8_200);
    expect(speech.controller.getState()).toMatchObject({
      phase: "idle", error: expect.stringContaining("stopped working") as string,
    });
    expect(speech.live()).toHaveLength(0);
  });

  it("releases the microphone at once when ended during a slow finish", async () => {
    const speech = setup();
    void speech.controller.startConversation();
    await speech.wait(100);
    const session = speech.latest();
    session.stop = () => {}; // the browser is slow to finish
    session.hear("who approves it");
    await speech.wait(2_200);
    expect(speech.controller.getState().phase).toBe("transcribing");
    speech.controller.stop();
    await speech.wait(50);
    expect(speech.controller.getState()).toMatchObject({ phase: "idle", error: null });
    expect(session.active).toBe(false);
    expect(speech.ask).not.toHaveBeenCalled();
  });

  it("reports silent or failed playback instead of stalling, and can be stopped", async () => {
    const speech = setup();
    speech.output.speak.mockImplementation(() => {});
    void speech.controller.speak("The owner approves.");
    await speech.wait(6_100);
    expect(speech.controller.getState()).toMatchObject({
      phase: "idle", error: expect.stringContaining("could not read the answer aloud") as string,
    });

    void speech.controller.speak("The owner approves.");
    await speech.wait(100);
    speech.controller.stopSpeaking();
    await speech.wait(50);
    expect(speech.controller.getState()).toMatchObject({ phase: "idle", error: null });
    expect(speech.output.cancel).toHaveBeenCalled();
  });

  it("prefers an on-device English voice", () => {
    const device = voice("Device", "en-GB", true);
    expect(chooseVoice([voice("Cloud", "en-US", false, true), voice("Deutsch", "de-DE", true), device])).toBe(device);
    expect(chooseVoice([voice("Cloud", "en-US", false)])?.name).toBe("Cloud");
    expect(chooseVoice([])).toBeNull();
  });

  it("speaks words, not citations or Markdown, in short pieces", () => {
    expect(toSpeechText("## Access\n- **Approval** is *required* [EPG-ACCESS-001#1].\n- See [policy](https://x.test)\n---"))
      .toBe("Access. Approval is required. See policy.");
    expect(toSpeechText("Set `access_level` to 4.5 [A#1][B-2#3]")).toBe("Set access_level to 4.5.");
    const pieces = splitForSpeech(`${"word ".repeat(100).trim()}. Next one.`);
    expect(pieces.every((piece) => piece.length <= 200)).toBe(true);
    expect(pieces.at(-1)).toBe("Next one.");
    expect(pieces.join(" ")).toBe(`${"word ".repeat(100).trim()}. Next one.`);
  });

  it("detects support", () => {
    expect(browserSpeechSupported()).toBe(false);
    installBrowserSpeech();
    expect(browserSpeechSupported()).toBe(true);
  });
});
