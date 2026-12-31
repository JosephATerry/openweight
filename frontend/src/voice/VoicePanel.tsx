import { AudioLines, FileText, Mic, MicOff, Play, ShieldCheck, Sparkles, Square, Volume2 } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { api, apiHostname } from "../api/client";
import type { ServiceInfoResponse } from "../api/types";
import type { VoiceState } from "./controller";
import type { VoiceEngine } from "./engine";
import { describeProcessing } from "./privacy";
import { VoiceSettings } from "./VoiceSettings";
import type { VoiceChoices } from "./voices";

const PREVIEW = "This is how answers will sound. Privileged access must be approved by someone other than the requester.";
const NO_CHOICES: VoiceChoices = { voices: [], chosen: null, active: null };
const noVoices = { subscribe: () => () => {}, getState: () => NO_CHOICES };

interface Status { tone: string; icon: LucideIcon; title: string; detail: string; microphoneOn: boolean }

function describeStatus(state: VoiceState, busy: boolean, hasAnswer: boolean): Status {
  switch (state.phase) {
    case "starting":
      return { tone: "idle", icon: Mic, title: "Starting", detail: "Allow microphone access if your browser asks.", microphoneOn: false };
    case "recording":
      return { tone: "listening", icon: Mic, title: "Recording", detail: "Select Finish recording when you are done.", microphoneOn: true };
    case "listening":
      return {
        tone: "listening", icon: Mic, title: "Listening", microphoneOn: true,
        detail: state.hearing ? "Hearing you. Pause when you are finished." : "Ask your question.",
      };
    case "transcribing":
      return { tone: "transcribing", icon: FileText, title: "Transcribing", detail: "Turning your speech into text.", microphoneOn: false };
    case "speaking":
      return { tone: "speaking", icon: Volume2, title: "Speaking", detail: "Reading aloud.", microphoneOn: false };
    default:
      return state.phase === "answering" || busy
        ? { tone: "generating", icon: Sparkles, title: "Generating answer", detail: "Finding evidence and checking citations.", microphoneOn: false }
        : { tone: "idle", icon: MicOff, title: "Ready", detail: hasAnswer ? "Ask another question or play the answer." : "Start when you are ready.", microphoneOn: false };
  }
}

export function VoicePanel({ engine, busy, answer, turnCount, onNewTopic }: {
  engine: VoiceEngine;
  busy: boolean;
  answer: string | null;
  turnCount: number;
  onNewTopic: () => void;
}) {
  const { controller, mode, supported, catalog } = engine;
  const { active: answerVoice } = useSyncExternalStore((catalog ?? noVoices).subscribe, (catalog ?? noVoices).getState);
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const [service, setService] = useState<ServiceInfoResponse | null>(null);
  useEffect(() => {
    if (mode !== "local") return;
    const request = new AbortController();
    // On failure the label keeps its most cautious wording.
    api.serviceInfo(request.signal).then(setService).catch(() => undefined);
    return () => request.abort();
  }, [mode]);

  const available = state.phase === "idle" && !busy;
  const status = describeStatus(state, busy, Boolean(answer));
  const StatusIcon = status.icon;
  const { transcribeMs, answerMs, synthesizeMs, totalMs } = state.timings;
  const timings: Array<[string, number | undefined]> = [
    ["Transcription", transcribeMs],
    ["Answer", answerMs],
    ["Speech", synthesizeMs],
    ["To first sound", totalMs],
  ];
  const measured = timings.flatMap(([label, value]) => value === undefined ? [] : [{ label, value }]);

  return (
    <section className="voice-panel" aria-labelledby="voice-heading">
      <div className="voice-panel__heading">
        <span className="voice-panel__icon"><AudioLines aria-hidden="true" /></span>
        <div>
          <h3 id="voice-heading">Ask by voice</h3>
          <p>Have a hands-free conversation, or record a single question to review before you send it.</p>
        </div>
      </div>
      {supported ? (
        <>
          <div className="voice-panel__controls">
            {state.conversation ? (
              <button className="button button--danger" type="button" onClick={() => controller.stop()}>
                <Square aria-hidden="true" /> End conversation
              </button>
            ) : (
              <button className="button button--primary" type="button" disabled={!available} onClick={() => void controller.startConversation()}>
                <AudioLines aria-hidden="true" /> Start conversation
              </button>
            )}
            {state.phase === "recording" ? (
              <button className="button button--danger" type="button" onClick={() => controller.finishRecording()}>
                <Square aria-hidden="true" /> Finish recording
              </button>
            ) : (
              <button className="button button--secondary" type="button" disabled={!available} onClick={() => void controller.startRecording()}>
                <Mic aria-hidden="true" /> Record question
              </button>
            )}
            {state.phase === "speaking" ? (
              <button className="button button--secondary" type="button" onClick={() => controller.stopSpeaking()}>
                <Square aria-hidden="true" /> Stop speaking
              </button>
            ) : (
              <button className="button button--secondary" type="button" disabled={!answer || !available} onClick={() => { if (answer) void controller.speak(answer); }}>
                <Play aria-hidden="true" /> Play answer
              </button>
            )}
            {state.phase !== "idle" && !state.conversation && state.phase !== "speaking" ? (
              <button className="button button--quiet" type="button" onClick={() => controller.stop()}>Cancel</button>
            ) : null}
          </div>
          <div className={`voice-status voice-status--${status.tone}`}>
            <StatusIcon aria-hidden="true" />
            <p role="status"><strong>{status.title}</strong> <span>{status.detail}</span></p>
            <span className="voice-status__microphone">{status.microphoneOn ? "Mic on" : "Mic off"}</span>
          </div>
        </>
      ) : (
        <p>
          {mode === "browser"
            ? "This browser does not support speech recognition. Use a current version of Chrome, Edge, or Safari, or type your question."
            : "This browser cannot record audio here. Use a current browser on localhost or HTTPS, or type your question."}
        </p>
      )}
      {state.notice ? <p>{state.notice}</p> : null}
      {state.error ? <p className="voice-panel__error" role="alert">{state.error}</p> : null}
      {measured.length ? (
        <dl className="voice-panel__timings" aria-label="Response timings">
          {measured.map(({ label, value }) => (
            <div key={label}><dt>{label}</dt><dd>{(value / 1_000).toFixed(1)} s</dd></div>
          ))}
        </dl>
      ) : null}
      {turnCount ? (
        <p className="voice-panel__context">
          Follow-up questions can refer to your last {turnCount === 1 ? "answer" : `${turnCount} answers`}.
          <button type="button" disabled={!available} onClick={onNewTopic}>New topic</button>
        </p>
      ) : null}
      {supported && catalog ? (
        <VoiceSettings catalog={catalog} disabled={!available} onPreview={() => void controller.speak(PREVIEW)} />
      ) : null}
      {supported ? (
        <p className="voice-panel__privacy"><ShieldCheck aria-hidden="true" />{describeProcessing(mode, answerVoice, service, apiHostname())}</p>
      ) : null}
    </section>
  );
}
