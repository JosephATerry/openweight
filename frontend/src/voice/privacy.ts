import type { ServiceInfoResponse } from "../api/types";
import type { VoiceMode } from "./engine";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Say only what the running service reports; claim less when it is unknown. */
export function describeProcessing(
  mode: VoiceMode,
  answerVoice: SpeechSynthesisVoice | null,
  service: ServiceInfoResponse | null,
  hostname: string,
): string {
  if (mode === "browser") {
    const reading = !answerVoice
      ? "Reading answers aloud may also send their text."
      : answerVoice.localService
        ? "Your browser reports that the answer voice runs on this device."
        : "The answer voice is an online service, so answer text is sent to its provider too.";
    return `Your browser may send your voice to its provider, such as Google, Microsoft, or Apple, to recognize speech. ${reading} OpenWeight receives only text, never audio. Do not share sensitive information.`;
  }
  if (!service) return "Recordings are sent to the OpenWeight server for transcription.";
  if (!LOOPBACK.has(hostname) || service.deployment_profile !== "local") {
    return "Speech is processed on the OpenWeight server. Recordings are not saved.";
  }
  // Other local-profile backends call a configurable address that may be remote.
  const localAnswers = service.backend === "gpt-oss" && service.inference_provider === "local_transformers";
  return localAnswers
    ? "Speech and answers are processed on this computer. Recordings are not saved."
    : "Speech is processed on this computer. Answers come from the configured model service. Recordings are not saved.";
}
