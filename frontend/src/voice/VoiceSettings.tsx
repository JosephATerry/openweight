import { Play, SlidersHorizontal } from "lucide-react";
import { useSyncExternalStore } from "react";

import type { VoiceCatalog } from "./voices";
import { voiceLabel, voiceQuality } from "./voices";

export function VoiceSettings({ catalog, disabled, onPreview }: {
  catalog: VoiceCatalog;
  disabled: boolean;
  onPreview: () => void;
}) {
  const { voices, chosen, active } = useSyncExternalStore(catalog.subscribe, catalog.getState);
  const groups = [
    { label: "Natural", voices: voices.filter((voice) => voiceQuality(voice) !== "standard") },
    { label: "Standard", voices: voices.filter((voice) => voiceQuality(voice) === "standard") },
  ].filter((group) => group.voices.length);
  // A saved voice this browser does not have is shown as automatic.
  const value = voices.some((voice) => voice.voiceURI === chosen) ? chosen ?? "" : "";

  return (
    <details className="voice-settings">
      <summary><SlidersHorizontal aria-hidden="true" /> Voice settings <span>{active ? voiceLabel(active) : "Browser default"}</span></summary>
      {voices.length ? (
        <div className="voice-settings__row">
          <label htmlFor="answer-voice">Answer voice</label>
          <select id="answer-voice" value={value} disabled={disabled} onChange={(event) => catalog.choose(event.target.value || null)}>
            <option value="">Automatic (recommended)</option>
            {groups.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.voices.map((voice) => (
                  <option key={voice.voiceURI} value={voice.voiceURI}>
                    {voiceLabel(voice)} · {voice.localService ? "on device" : "online"}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <button className="button button--secondary" type="button" disabled={disabled} onClick={onPreview}>
            <Play aria-hidden="true" /> Preview
          </button>
        </div>
      ) : <p>This browser has not listed any English voices, so its default will be used.</p>}
      <p>Your choice is saved only in this browser.</p>
    </details>
  );
}
