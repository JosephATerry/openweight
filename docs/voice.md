# Voice AI

Optional voice for the Policy & Evidence page: ask by microphone, get the same
cited written answer, and hear it spoken. It is turn-based. It is not real-time
streaming, and you cannot interrupt it by talking.

Voice is hidden unless a build sets `VITE_VOICE_MODE`:

| Mode | Speech recognition and voice | Intended for |
|---|---|---|
| empty (default) | None; the page is unchanged | Any build |
| `local` | Faster-Whisper and Piper on your computer. Also needs `OPENWEIGHT_VOICE_ENABLED=true`, which the API rejects outside the `local` profile | Private local use |
| `browser` | The visitor's own browser (Web Speech API) | Azure and Hugging Face |

Both modes share one interface, controller, and answer workflow. Hosted images
contain no speech model or speech library.

## How a spoken question is answered

This is `local` mode. In `browser` mode the browser replaces the first and last
steps, and OpenWeight receives only text.

```text
microphone -> browser recording (WebM/Opus)
  -> POST /v1/voice/transcribe      Faster-Whisper on the CPU
  -> POST /v1/policy/conversation/stream   LangGraph workflow
       understand_follow_up         only when there are earlier turns
       grounded_answer              existing retrieval, GPT-OSS, citation check
  -> POST /v1/voice/synthesize      Piper, only after citations validate
  -> loudspeaker
```

- **Follow-ups.** The browser sends up to three earlier answered turns. They are
  used only to rewrite a follow-up as a standalone question, which is shown as
  "Understood as". They are never evidence: every answer is retrieved and
  citation-checked from scratch, and can still abstain. The server stores no
  conversation. If a hosted rewrite fails quickly for a temporary reason
  (connection, timeout, provider 5xx, or empty reply), it is repeated once after
  half a second. Rate-limit and credential failures are not repeated.
- **Typed questions.** They keep the original workflow and answer length unless
  they follow a spoken question.
- **Manual mode.** The transcript goes into the question box for correction and
  is sent only when you ask. Typed questions are not spoken unless you select
  Play answer.
- **Hands-free mode.** Listen, transcribe, answer, speak, listen again. A
  question ends after 1.2 seconds of quiet, judged by loudness relative to the
  room; Whisper's speech detector then rejects clips without speech. In `browser`
  mode the browser decides, with a two-second limit on silence.
- **Echo prevention.** The microphone is off from the end of a question until
  0.4 seconds after playback, in addition to the browser's echo cancellation.
- **Ending.** Conversations end on request, after 45 seconds without speech,
  after three failures in a row, or if the tab is hidden while listening or the
  microphone is disconnected.
- **Limits.** Voice cannot propose or approve access changes.

## Components

| Module in `src/openweight_platform/voice/` | Role |
|---|---|
| `stt.py` | Decodes browser audio to 16 kHz mono, trims silence with voice activity detection, and transcribes with Faster-Whisper on the CPU. |
| `tts.py`, `piper_worker.py` | Speaks text through a separate, restartable Piper process that receives no credentials. |
| `speech_text.py` | Removes citation IDs and Markdown from the *spoken* text only. The written answer keeps them. |
| `evaluation.py` | Word error rate (WER). |

The conversation graph is `orchestration/conversation.py`, the endpoints are
`api/app.py` (conversation) and `api/voice_routes.py` (local speech), and the browser code is `frontend/src/voice/`.

In `local` mode, audio is held in memory and never written to disk or logged. Uploads are
limited to 5 MB and 60 seconds; duration is checked while decoding because a
small compressed file can expand to hours of audio.

## Local installation

Use a virtual environment that already has `requirements.txt`, then:

```bash
.venv/bin/python -m pip install --requirement requirements-voice.txt
.venv/bin/python - <<'PY'
from huggingface_hub import snapshot_download

whisper = ["config.json", "model.bin", "tokenizer.json", "vocabulary.*"]
for repository, revision, folder, files in (
    ("Systran/faster-whisper-base.en", "3d3d5dee26484f91867d81cb899cfcf72b96be6c",
     "faster-whisper-base.en", whisper),
    ("Systran/faster-whisper-small.en", "d1d751a5f8271d482d14ca55d9e2deeebbae577f",
     "faster-whisper-small.en", whisper),
    ("rhasspy/piper-voices", "8d2c956a41f53fda9e69322732b123196795ab29",
     "piper", ["en/en_US/ljspeech/medium/*"]),
):
    snapshot_download(repository, revision=revision,
                      local_dir=f"models/voice/{folder}", allow_patterns=files)
PY
PYTHONPATH=src .venv/bin/python scripts/smoke_voice.py
```

Build the voice frontend (Node 22) into its own ignored folder, then start the
demo with a local PostgreSQL container that already holds the policy index:

```bash
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/w" -w /w/frontend \
  -e VITE_VOICE_MODE=local -e VITE_DEMO_MODE=true node:22.23.2-bookworm-slim \
  sh -c "npm ci --ignore-scripts && npm run build -- --outDir ../.cache/voice-frontend"
docker start openweight-policy-manual-postgres
.venv/bin/python scripts/run_voice_demo.py
```

Open `http://localhost:8000/assistant`. Browsers allow the microphone only on
`localhost` or HTTPS. Ask one question first: it also loads GPT-OSS, which takes
longer. The launcher needs internet access because loading GPT-OSS verifies the
publisher of its GPU kernel.

`models/` and `.venv/` are ignored by Git and Docker. A missing model is an
error; it never triggers a download at runtime.

PyAV 19 removed an option that Faster-Whisper 1.2.1's own file decoder still
uses, so pass that library decoded samples (as `stt.py` does), not files.

## Hosted voice (`browser` mode)

- **Privacy.** Many browsers send recognition audio to their vendor, and online
  voices send the text being read. The panel says so before the microphone is
  used, and says whether the current answer voice is online or on the device.
  OpenWeight receives only text.
- **Answer voice.** Natural voices are preferred, judged by name because browsers
  do not report quality. The best ones are often online: in Edge on Windows, 46
  of 49 English voices are online and natural, and the on-device ones sound
  older. At equal quality an on-device voice wins. If an online voice fails, the
  answer finishes with an on-device one. Older voices are slowed by 5%.
- **Voice settings.** Visitors can choose and preview a voice. Only that choice is
  stored, in the browser's `localStorage`. A saved voice that is missing from the
  current browser is replaced by the automatic one.
- **Support.** Current Chrome, Edge, and Safari offer speech recognition, with
  differences between versions. Firefox does not; visitors see an explanation
  and can still type.
- **Cost and limits.** No new service or key. The conversation endpoint uses the
  same access rule and per-visitor limit as typed questions. A follow-up makes
  one extra model call to understand the question, so it uses more metered
  inference than a first question.
- **Azure sleep.** Voice changes nothing about scale-to-zero or the wake-up
  screen.

To preview it locally, build with `VITE_VOICE_MODE=browser` and
`--outDir ../.cache/voice-frontend-browser`, then run
`scripts/run_voice_demo.py --voice-mode browser` and use Chrome or Edge.

### Turning it on and off

Merging does not turn voice on. Each site has its own switch, read at build time:

| Site | Switch | Takes effect |
|---|---|---|
| Hugging Face | Space variable `VITE_VOICE_MODE=browser` | When the Space rebuilds |
| Azure | Variable `AZURE_FRONTEND_VOICE_MODE=browser` in the `azure-production` GitHub environment | At the next approved deployment, which publishes the static site |

Deploy the backend no later than the frontend, because voice needs
`/v1/policy/conversation/stream`; the existing Azure workflow already does so.
To turn voice off, remove the variable and rebuild. To undo a release, follow
[ci_cd.md](ci_cd.md). There is no database change to reverse.

## Licensing

| Component | License | Consequence |
|---|---|---|
| Faster-Whisper and the two Whisper models | MIT | Keep the notices when redistributing. |
| Piper (`piper-tts`) | GPL-3.0-or-later | Optional and local only. Not in any requirements file or image used for deployment. |
| Piper `ljspeech` voice | Model card lists its dataset as public domain; the voice repository is marked MIT | Other Piper voices have different, sometimes restrictive, terms. Check each model card. |

Only `piper_worker.py` imports Piper, always as a separate process, and a test
fails if Piper reaches a deployment file. The Hugging Face export copies `src/`,
so that small script is included there, but Piper itself is not. Distributing
Piper with this project would need a license review first; this is not legal
advice.

## Local measurements

2026-12-31, Intel i9-10900K and RTX 3090 under WSL2. Questions were synthetic
and spoken by Piper, which is far clearer than a real microphone.

**Whole turn** (`scripts/benchmark_voice.py`, `base.en`, warm model, 6 turns).
Total runs from the end of the recording until speech is ready to play.
Hands-free mode adds the 1.2 seconds of quiet that ends a question.

| Step | Median | Slowest |
|---|---|---|
| Transcription | 0.43 s | 0.46 s |
| Grounded answer | 15.1 s | 29.1 s |
| Speech synthesis | 0.37 s | 0.98 s |
| Total | 15.7 s | 30.5 s |

These figures include a fix to the local GPT-OSS adapter, which also applies to
typed local questions. It had requested low reasoning in a system message, which
the chat template ignores, so the model ran at medium and could use up its token
budget before answering. It now sets `reasoning_effort="low"` directly.

GPT-OSS dominates. Under Transformers it generates about 13 tokens per second on
this machine, and it reasons before answering. The slowest turns are ones where
the first draft had no valid citation and the single corrective retry ran.

**Speech recognition alone** (`scripts/smoke_voice.py`, six questions, three
timed runs each):

| Model | Median decode + transcribe | Max | WER on Piper speech |
|---|---|---|---|
| `base.en` | 0.46 s | 0.52 s | 0/49 words |
| `small.en` | 1.20 s | 1.29 s | 1/49 words |

These WER figures are a best case, and the sample is too small to rank the
models. Set `OPENWEIGHT_VOICE_STT_MODEL` to try `small.en`.

## Known limitations

- `browser` mode was tested in Chromium with a scripted recognizer and voice,
  because test browsers have no speech service. Real recognition worked in a
  manual check, but its accuracy and hosted latency have not been measured. Speech
  output was also run in Edge on Windows, where a natural voice started in about
  0.5 seconds.
- Stopping a conversation silences it immediately, but GPT-OSS finishes its
  current answer in the background, so the next question may wait.
- Loudness-based detection cannot tell speech from other sounds. Loud rooms and
  long mid-sentence pauses can end a question late or early.
- The `local` workflow was tested in Chromium with a recorded question as its
  microphone. Real microphones, loudspeaker echo, accents, Firefox, and Safari
  have not been tested.
- English only.
