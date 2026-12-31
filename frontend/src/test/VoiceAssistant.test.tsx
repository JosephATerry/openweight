import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../App";
import type { ServiceInfoResponse } from "../api/types";
import { describeProcessing } from "../voice/privacy";
import { installBrowserSpeech } from "./browserSpeechFakes";
import { installMockApi } from "./mockApi";

const audio = vi.hoisted(() => ({
  supported: true,
  play: vi.fn(async (_: Blob, onStart: () => void) => { onStart(); }),
}));

vi.mock("../voice/audio", () => ({
  voiceSupported: () => audio.supported,
  openMicrophone: async () => ({
    startClip: () => {},
    finishClip: async () => new Blob(["x"], { type: "audio/webm;codecs=opus" }),
    discardClip: () => {},
    setEnabled: () => {},
    level: () => 0,
    close: () => {},
  }),
  createSpeechPlayer: () => ({ play: audio.play, stop: () => {} }),
}));

function renderVoice(mode = "local") {
  vi.stubEnv("VITE_DEMO_MODE", "true");
  vi.stubEnv("VITE_VOICE_MODE", mode);
  render(<MemoryRouter initialEntries={["/assistant"]}><App /></MemoryRouter>);
}

async function recordQuestion(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Record question" }));
  await user.click(await screen.findByRole("button", { name: "Finish recording" }));
}

describe("voice on the assistant page", () => {
  beforeEach(() => { audio.supported = true; });
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

  it("is absent unless the build enables it", () => {
    installMockApi();
    renderVoice("");
    expect(screen.getByLabelText("Question")).toBeInTheDocument();
    expect(screen.queryByText("Ask by voice")).not.toBeInTheDocument();
  });

  it("lets the user correct a transcript, then speaks the cited answer", async () => {
    const { calls } = installMockApi({ transcript: "What governs excess?" });
    const user = userEvent.setup();
    renderVoice();
    await recordQuestion(user);

    const field = screen.getByLabelText("Question");
    await waitFor(() => expect(field).toHaveValue("What governs excess?"));
    expect(calls.some((call) => call.path.includes("/stream"))).toBe(false);
    await user.clear(field);
    await user.type(field, "What governs access?");
    await user.click(screen.getByRole("button", { name: "Ask policy question" }));

    expect(await screen.findByText("Citations validated against retrieved evidence")).toBeInTheDocument();
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1));
    expect(calls).toContainEqual({
      path: "/v1/policy/conversation/stream", method: "POST", body: { question: "What governs access?", history: [] },
    });
    expect(screen.getByLabelText("Response timings")).toHaveTextContent("Speech");
  });

  it("sends earlier turns with a follow-up until a new topic is started", async () => {
    const { calls } = installMockApi({ standaloneQuestion: "Who approves privileged access?" });
    const user = userEvent.setup();
    renderVoice();
    const ask = async (question: string) => {
      await user.clear(screen.getByLabelText("Question"));
      await user.type(screen.getByLabelText("Question"), question);
      await user.click(screen.getByRole("button", { name: "Ask policy question" }));
      await screen.findByText("Citations validated against retrieved evidence");
    };
    const histories = () => calls
      .filter((call) => call.path === "/v1/policy/conversation/stream")
      .map((call) => (call.body as { history: unknown[] }).history.length);

    // A typed question keeps the original workflow and stays silent.
    await ask("Typed?");
    expect(calls.map((call) => call.path)).toContain("/v1/policy/query/stream");
    expect(histories()).toEqual([]);
    expect(audio.play).not.toHaveBeenCalled();

    await recordQuestion(user);
    await waitFor(() => expect(screen.getByLabelText("Question")).toHaveValue("What governs access?"));
    await ask("First?");
    await ask("Who approves it?");
    expect(screen.getByText("Who approves privileged access?")).toBeInTheDocument();
    expect(histories()).toEqual([0, 1]);
    await user.click(screen.getByRole("button", { name: "New topic" }));
    await ask("Unrelated?");
    expect(histories()).toEqual([0, 1]);
    expect(calls.at(-1)).toMatchObject({ path: "/v1/policy/query/stream", body: { question: "Unrelated?" } });
  });

  it("speaks the retry message and keeps a blocked answer out of follow-ups", async () => {
    const message = "I couldn't produce a properly cited answer. Please try again.";
    const { calls } = installMockApi({ queryResult: {
      status: "citations_invalid", answer: message, citations: [], citation_valid: false, evidence: [],
    } });
    const user = userEvent.setup();
    renderVoice();
    await recordQuestion(user);
    await waitFor(() => expect(screen.getByLabelText("Question")).toHaveValue("What governs access?"));
    await user.click(screen.getByRole("button", { name: "Ask policy question" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    // No turn was kept, so the retry is a fresh question.
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/v1/policy/query/stream"));
  });

  it("shows safe voice errors and keeps typing available", async () => {
    installMockApi({ transcribeErrorCode: "no_speech" });
    const user = userEvent.setup();
    renderVoice();
    await recordQuestion(user);

    expect(await screen.findByRole("alert")).toHaveTextContent("No speech was heard");
    expect(screen.queryByText("raw-private-detail")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toBeEnabled();
  });

  it("leads with the conversation and disables controls that cannot work yet", async () => {
    installMockApi();
    const user = userEvent.setup();
    renderVoice();
    const panel = within(screen.getByRole("region", { name: "Ask by voice" }));
    expect(panel.getAllByRole("button").map((button) => button.textContent?.trim())).toEqual([
      "Start conversation", "Record question", "Play answer",
    ]);
    expect(panel.getByRole("button", { name: "Start conversation" })).toHaveClass("button--primary");
    expect(panel.getByRole("button", { name: "Play answer" })).toBeDisabled();
    expect(panel.getByText("Mic off")).toBeInTheDocument();

    await user.click(panel.getByRole("button", { name: "Start conversation" }));
    expect(await panel.findByText("Mic on")).toBeInTheDocument();
    expect(panel.getByRole("status")).toHaveTextContent("Listening");
    expect(panel.getByRole("button", { name: "Record question" })).toBeDisabled();
    await user.click(panel.getByRole("button", { name: "End conversation" }));
    expect(await panel.findByRole("button", { name: "Start conversation" })).toBeEnabled();
  });

  it("shows typed questions as generating and then allows playback", async () => {
    let release!: () => void;
    installMockApi({ queryGate: new Promise<void>((resolve) => { release = resolve; }) });
    const user = userEvent.setup();
    renderVoice();
    await user.type(screen.getByLabelText("Question"), "What governs access?");
    await user.click(screen.getByRole("button", { name: "Ask policy question" }));
    const panel = within(screen.getByRole("region", { name: "Ask by voice" }));
    expect(panel.getByRole("status")).toHaveTextContent("Generating answer");
    expect(panel.getByRole("button", { name: "Start conversation" })).toBeDisabled();
    release();
    await waitFor(() => expect(panel.getByRole("button", { name: "Play answer" })).toBeEnabled());
  });

  it("claims local processing only when the running service supports it", () => {
    const service = {
      deployment_profile: "local", backend: "gpt-oss", inference_provider: "local_transformers",
    } as ServiceInfoResponse;
    expect(describeProcessing("local", null, service, "localhost")).toContain("Speech and answers are processed on this computer");
    expect(describeProcessing("local", null, { ...service, backend: "muse-glimmer" }, "localhost")).toContain("configured model service");
    for (const label of [
      describeProcessing("local", null, null, "localhost"),
      describeProcessing("local", null, service, "voice.example.test"),
      describeProcessing("local", null, { ...service, deployment_profile: "azure" }, "localhost"),
    ]) expect(label).not.toContain("this computer");
  });

  it("explains an unsupported browser", () => {
    audio.supported = false;
    installMockApi();
    renderVoice();
    expect(screen.getByText(/This browser cannot record audio here/)).toBeInTheDocument();
  });

  it("keeps the same workflow when the browser handles speech", async () => {
    const browser = installBrowserSpeech();
    const { calls } = installMockApi();
    const user = userEvent.setup();
    renderVoice("browser");
    const panel = within(screen.getByRole("region", { name: "Ask by voice" }));
    expect(panel.getByText(/may send your voice/)).toBeInTheDocument();

    await user.click(panel.getByRole("button", { name: "Start conversation" }));
    await panel.findByText("Mic on");
    act(() => {
      browser.sessions[0]?.hear("what governs access");
      browser.sessions[0]?.end();
    });

    expect(await screen.findByText("Citations validated against retrieved evidence")).toBeInTheDocument();
    await waitFor(() => expect(browser.spoken).toEqual(["Privileged access requires explicit approval and evidence."]));
    expect(panel.getByText("Mic off")).toBeInTheDocument();
    expect(calls).toContainEqual({
      path: "/v1/policy/conversation/stream", method: "POST", body: { question: "what governs access", history: [] },
    });
    expect(calls.some((call) => call.path.startsWith("/v1/voice/"))).toBe(false);
    expect(panel.getByLabelText("Response timings")).not.toHaveTextContent("Transcription");
    await user.click(panel.getByRole("button", { name: "End conversation" }));
  });

  it("offers, previews, and remembers an answer voice, and discloses online ones", async () => {
    const browser = installBrowserSpeech();
    const { calls } = installMockApi();
    const user = userEvent.setup();
    renderVoice("browser");
    const panel = within(screen.getByRole("region", { name: "Ask by voice" }));
    expect(panel.getByText(/answer voice is an online service/)).toBeInTheDocument();
    await user.click(panel.getByText("Voice settings"));
    const select = panel.getByRole("combobox", { name: "Answer voice" });
    expect(select).toHaveDisplayValue("Automatic (recommended)");

    await user.selectOptions(select, panel.getByRole("option", { name: /Device/ }));
    expect(panel.getByText(/answer voice runs on this device/)).toBeInTheDocument();
    await user.click(panel.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(browser.queue.at(-1)?.voice?.name).toBe("Device"));
    expect(select).toBeDisabled();
    await user.click(panel.getByRole("button", { name: "Stop speaking" }));
    await waitFor(() => expect(select).toBeEnabled());
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    cleanup();
    renderVoice("browser");
    expect(screen.getByRole("combobox", { name: "Answer voice", hidden: true })).toHaveDisplayValue(/Device/);
  });

  it("leaves local voice without browser voice settings", () => {
    installMockApi();
    renderVoice();
    expect(screen.queryByText("Voice settings")).not.toBeInTheDocument();
  });

  it("explains a browser without speech recognition", () => {
    installMockApi();
    renderVoice("browser");
    expect(screen.getByText(/does not support speech recognition/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start conversation" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toBeEnabled();
  });
});
