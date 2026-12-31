import { act, render, screen, waitFor, within } from "@testing-library/react";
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
  afterEach(() => { vi.unstubAllGlobals(); });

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
    expect(describeProcessing("local", service, "localhost")).toContain("Speech and answers are processed on this computer");
    expect(describeProcessing("local", { ...service, backend: "muse-glimmer" }, "localhost")).toContain("configured model service");
    for (const label of [
      describeProcessing("local", null, "localhost"),
      describeProcessing("local", service, "voice.example.test"),
      describeProcessing("local", { ...service, deployment_profile: "azure" }, "localhost"),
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

  it("explains a browser without speech recognition", () => {
    installMockApi();
    renderVoice("browser");
    expect(screen.getByText(/does not support speech recognition/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start conversation" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toBeEnabled();
  });
});
