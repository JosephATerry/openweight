import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  browserSpeechSupported, browserTranscript, createBrowserSpeechPlayer, openBrowserRecognition,
} from "../voice/browserSpeech";
import { VoiceController } from "../voice/controller";
import type { VoiceHandlers } from "../voice/controller";
import { splitForSpeech, toSpeechText } from "../voice/speechText";
import { rankVoices, speakingRate, VoiceCatalog, voiceLabel } from "../voice/voices";
import { FakeRecognition, installBrowserSpeech, voice } from "./browserSpeechFakes";

const ONLINE = voice("Cloud (Natural)", "en-US", false);
const DEVICE = voice("Device", "en-GB", true);
const ANSWER = `The owner approves [EPG-ACCESS-001#1]. ${"It is logged and reviewed. ".repeat(8)}`;

function setup(voices = [DEVICE, ONLINE]) {
  const browser = installBrowserSpeech(voices);
  const catalog = new VoiceCatalog();
  const ask = vi.fn<VoiceHandlers["ask"]>(async () => ANSWER);
  const onTranscript = vi.fn();
  const controller = new VoiceController({
    openMicrophone: () => openBrowserRecognition(),
    player: createBrowserSpeechPlayer(catalog),
    transcribe: browserTranscript,
    synthesize: async (text) => text,
    isHidden: () => false,
    now: () => performance.now(),
  });
  controller.setHandlers({ ask, onTranscript });
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const live = () => browser.sessions.filter((session) => session.active);
  return { ...browser, catalog, controller, ask, onTranscript, wait, live, latest: () => browser.sessions.at(-1)! };
}

describe("browser speech", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });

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
    expect(speech.spoken).toHaveLength(2);
    expect(speech.spoken.join(" ")).toBe(`The owner approves. ${"It is logged and reviewed. ".repeat(8)}`.trim());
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
    await speech.wait(12_200);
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

  it("ranks real voices by how natural they sound", () => {
    const names = (...voices: SpeechSynthesisVoice[]) => rankVoices(voices).map((item) => item.name);
    const david = voice("Microsoft David - English (United States)", "en-US", true, true);
    const ana = voice("Microsoft Ana Online (Natural) - English (United States)", "en-US", false);
    const ava = voice("Microsoft Ava Online (Natural) - English (United States)", "en-US", false);
    const google = voice("Google US English", "en-US", false);
    expect(names(david, ana, ava, voice("Katja (Natural)", "de-DE", false))).toEqual([ava.name, david.name, ana.name]);
    expect(names(david, google)[0]).toBe(google.name);
    expect(names(voice("Zarvox", "en-US", true, true), voice("Samantha", "en-US", true))[0]).toBe("Samantha");
    // Equal quality: the voice that needs no network wins.
    expect(names(voice("Ava (Premium)", "en-US", false), voice("Zoe (Premium)", "en-US", true))[0]).toBe("Zoe (Premium)");
    expect(voiceLabel(ava)).toBe("Ava (US)");
    expect(voiceLabel(google)).toBe("Google US English");
    expect([speakingRate(ava), speakingRate(david), speakingRate(null)]).toEqual([1, 0.95, 0.95]);
  });

  it("speaks with the chosen voice, remembers it, and survives its absence", async () => {
    const speech = setup();
    void speech.controller.speak("One.");
    await speech.wait(10);
    expect(speech.queue.at(-1)?.voice?.name).toBe(ONLINE.name);
    speech.controller.stopSpeaking();
    await speech.wait(10);

    speech.catalog.choose(DEVICE.voiceURI);
    void speech.controller.speak("Two.");
    await speech.wait(10);
    expect(speech.queue.at(-1)).toMatchObject({ voice: DEVICE, rate: 0.95 });
    speech.controller.stopSpeaking();

    expect(await setup().catalog.ready()).toBe(DEVICE);
    expect(await setup([ONLINE]).catalog.ready()).toBe(ONLINE); // another browser
    speech.catalog.choose(null);
    expect(await setup().catalog.ready()).toBe(ONLINE);
  });

  it("waits for voices that load late, with or without the browser event", async () => {
    const speech = setup([]);
    void speech.controller.speak("One.");
    await speech.wait(100);
    expect(speech.spoken).toEqual([]);
    speech.output.getVoices.mockReturnValue([ONLINE]);
    await speech.wait(200);
    expect(speech.queue.at(-1)?.voice).toBe(ONLINE);
    speech.controller.stopSpeaking();

    const none = setup([]);
    void none.controller.speak("One.");
    await none.wait(1_600);
    expect(none.queue.at(-1)).toMatchObject({ text: "One.", voice: null, lang: "en-US" });
    none.controller.stopSpeaking();
  });

  it.each(["error", "silence"])("finishes on the device after an online voice %s", async (problem) => {
    const speech = setup();
    speech.output.speak.mockImplementation((utterance) => {
      speech.queue.push(utterance);
      if (utterance.voice === DEVICE) utterance.onstart?.();
      else if (problem === "error") utterance.onerror?.();
    });
    void speech.controller.speak("The owner approves.");
    await speech.wait(6_100);
    expect(speech.queue.map((item) => [item.text, item.voice?.name])).toEqual([
      ["The owner approves.", ONLINE.name], ["The owner approves.", DEVICE.name],
    ]);
    expect(speech.controller.getState()).toMatchObject({ phase: "speaking", error: null });
    // A late event from the abandoned voice must not end the one now speaking.
    speech.queue[0]?.onend?.();
    await speech.wait(10);
    expect(speech.controller.getState().phase).toBe("speaking");
    speech.queue[1]?.onend?.();
    await speech.wait(10);
    expect(speech.controller.getState()).toMatchObject({ phase: "idle", error: null });
  });

  it("still works when browser storage is blocked", async () => {
    const blocked = () => { throw new DOMException("x", "SecurityError"); };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked, removeItem: blocked, clear: () => {} });
    const speech = setup();
    speech.catalog.choose(DEVICE.voiceURI);
    expect(await speech.catalog.ready()).toBe(DEVICE);
  });

  it("speaks words, not citations or Markdown, in short pieces", () => {
    expect(toSpeechText("## Access\n- **Approval** is *required* [EPG-ACCESS-001#1].\n- See [policy](https://x.test)\n---"))
      .toBe("Access. Approval is required. See policy.");
    expect(toSpeechText("Set `access_level` to 4.5 [A#1][B-2#3]")).toBe("Set access_level to 4.5.");
    const pieces = splitForSpeech(`${"word ".repeat(100).trim()}. Next one.`);
    expect(pieces.every((piece) => piece.length <= 200)).toBe(true);
    expect(pieces.at(-1)).toMatch(/word\. Next one\.$/); // short sentences stay together
    expect(pieces.join(" ")).toBe(`${"word ".repeat(100).trim()}. Next one.`);
  });

  it("detects support", () => {
    expect(browserSpeechSupported()).toBe(false);
    installBrowserSpeech();
    expect(browserSpeechSupported()).toBe(true);
  });
});
