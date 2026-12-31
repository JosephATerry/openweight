"""Model-free tests for the optional local speech layer."""

from __future__ import annotations

import io
import subprocess
import sys
import wave
from pathlib import Path
from types import SimpleNamespace

import pytest

from openweight_platform.voice.errors import (
    InvalidAudioError,
    InvalidSpeechTextError,
    NoSpeechError,
    SynthesisTimeoutError,
    VoiceUnavailableError,
)
from openweight_platform.voice.evaluation import word_error_rate, word_errors
from openweight_platform.voice.speech_text import to_speech_text
from openweight_platform.voice.stt import WhisperTranscriber, decode_audio
from openweight_platform.voice.tts import PiperSynthesizer


ROOT = Path(__file__).resolve().parents[1]


def wav_bytes(seconds: float, rate: int = 16_000) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(b"\x00\x00" * int(seconds * rate))
    return output.getvalue()


# --- speech text ---------------------------------------------------------


def test_speech_text_drops_citations_and_markdown_but_keeps_words() -> None:
    answer = (
        "## Privileged access\n\n"
        "**Manager approval** is required [EPG-ACCESS-001#0].\n"
        "- MFA must be enabled [EPG-ACCESS-001#1] [EPG-MFA-010#0]\n"
        "1. Access ends after `30` days."
    )
    assert to_speech_text(answer) == (
        "Privileged access. Manager approval is required. "
        "MFA must be enabled. Access ends after 30 days."
    )


def test_speech_text_keeps_identifiers_and_ordinary_brackets() -> None:
    assert to_speech_text("Use set_status [see note] now.") == (
        "Use set_status [see note] now."
    )
    assert to_speech_text(" \n[EPG-ACCESS-001#0]\n") == ""


# --- word error rate -----------------------------------------------------


def test_word_error_rate_counts_each_error_kind() -> None:
    assert word_error_rate("Is MFA required?", "is mfa required") == 0
    assert word_errors("the cat sat", "the dog sat") == (1, 3)  # substitution
    assert word_errors("the cat sat", "the sat") == (1, 3)  # deletion
    assert word_errors("the cat sat", "the big cat sat") == (1, 3)  # insertion
    assert word_error_rate("hello", "a b c") == 3  # WER can exceed 100%
    with pytest.raises(ValueError):
        word_error_rate("?!", "words")


# --- speech to text ------------------------------------------------------


class FakeWhisper:
    def __init__(self, *texts: str) -> None:
        self.texts = texts
        self.options: dict[str, object] = {}

    def transcribe(self, samples: object, **options: object):
        self.options = options
        info = SimpleNamespace(duration=2.0, duration_after_vad=1.5)
        return (SimpleNamespace(text=text) for text in self.texts), info


def transcriber(tmp_path: Path, model: object, **options: object) -> WhisperTranscriber:
    return WhisperTranscriber(
        tmp_path,
        loader=lambda path, threads: model,
        decoder=lambda data, limit: [0.0],
        **options,  # type: ignore[arg-type]
    )


def test_transcription_joins_segments_and_uses_vad(tmp_path: Path) -> None:
    model = FakeWhisper(" Is MFA", " required? ")
    result = transcriber(tmp_path, model).transcribe(b"audio")

    assert result.text == "Is MFA required?"
    assert (result.audio_seconds, result.speech_seconds) == (2.0, 1.5)
    assert result.transcription_seconds >= 0
    assert model.options["vad_filter"] is True


def test_transcription_rejects_bad_input_before_loading(tmp_path: Path) -> None:
    def fail(*_: object) -> object:
        raise AssertionError("model must not load")

    subject = WhisperTranscriber(tmp_path, max_audio_bytes=4, loader=fail)
    with pytest.raises(InvalidAudioError):
        subject.transcribe(b"")
    with pytest.raises(InvalidAudioError):
        subject.transcribe(b"12345")


def test_silence_is_reported_instead_of_an_empty_question(tmp_path: Path) -> None:
    with pytest.raises(NoSpeechError):
        transcriber(tmp_path, FakeWhisper()).transcribe(b"audio")


def test_missing_model_never_falls_back_to_a_download(tmp_path: Path) -> None:
    subject = WhisperTranscriber(tmp_path / "missing", decoder=lambda *_: [0.0])
    with pytest.raises(VoiceUnavailableError):
        subject.transcribe(b"audio")


def test_real_decoder_bounds_duration_and_rejects_non_audio() -> None:
    pytest.importorskip("av", reason="requires requirements-voice.txt")

    samples = decode_audio(wav_bytes(1.0, rate=48_000), 2.0)
    assert abs(len(samples) - 16_000) < 200
    with pytest.raises(InvalidAudioError, match="too long"):
        decode_audio(wav_bytes(3.0), 2.0)
    with pytest.raises(InvalidAudioError, match="decoded"):
        decode_audio(b"this is not audio", 2.0)


# --- text to speech ------------------------------------------------------

# Speaks the worker protocol without Piper. "crash" and "hang" simulate faults.
FAKE_WORKER = """
import io, json, os, sys, time, wave
def reply(ok, data=b""):
    sys.stdout.buffer.write(json.dumps({"ok": ok, "bytes": len(data)}).encode() + b"\\n" + data)
    sys.stdout.buffer.flush()
reply(True)
for line in sys.stdin:
    text = json.loads(line)["text"]
    if text == "crash": os._exit(3)
    if text == "hang": time.sleep(60)
    if text == "fail": reply(False); continue
    if text == "secret": text = os.environ.get("HF_TOKEN", "")
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(100)
        wav.writeframes(b"\\0\\0" * len(text))
    reply(True, out.getvalue())
"""


@pytest.fixture
def synthesizer(tmp_path: Path):
    model = tmp_path / "voice.onnx"
    model.touch()
    subject = PiperSynthesizer(
        model,
        timeout_seconds=0.5,
        max_text_characters=20,
        command=[sys.executable, "-c", FAKE_WORKER],
    )
    yield subject
    subject.close()


def test_synthesis_reuses_one_worker(synthesizer: PiperSynthesizer) -> None:
    result = synthesizer.synthesize("hello  there\n")
    first = synthesizer._process
    synthesizer.synthesize("again")

    assert result.wav.startswith(b"RIFF")
    assert result.audio_seconds == pytest.approx(0.11)
    assert synthesizer._process is first


@pytest.mark.parametrize(
    ("text", "error"),
    [("crash", VoiceUnavailableError), ("hang", SynthesisTimeoutError)],
)
def test_worker_recovers_after_a_fault(
    synthesizer: PiperSynthesizer, text: str, error: type[Exception]
) -> None:
    with pytest.raises(error):
        synthesizer.synthesize(text)
    assert synthesizer.synthesize("ok").audio_seconds > 0


def test_one_failed_request_keeps_the_worker(synthesizer: PiperSynthesizer) -> None:
    synthesizer.load()
    process = synthesizer._process
    with pytest.raises(VoiceUnavailableError):
        synthesizer.synthesize("fail")
    synthesizer.synthesize("ok")
    assert synthesizer._process is process


def test_synthesis_validates_text_and_model(
    synthesizer: PiperSynthesizer, tmp_path: Path
) -> None:
    for text in ("  ", "x" * 21):
        with pytest.raises(InvalidSpeechTextError):
            synthesizer.synthesize(text)
    with pytest.raises(VoiceUnavailableError):
        PiperSynthesizer(tmp_path / "missing.onnx").synthesize("hello")


def test_worker_does_not_inherit_credentials(
    synthesizer: PiperSynthesizer, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HF_TOKEN", "placeholder")
    assert synthesizer.synthesize("secret").audio_seconds == 0


# --- isolation from deployed images --------------------------------------


def test_voice_dependencies_stay_out_of_deployed_images_and_ci() -> None:
    for name in (
        "Dockerfile",
        "requirements.txt",
        "requirements-container.txt",
        "requirements-ci.txt",
        "scripts/export_huggingface_space.py",
    ):
        content = (ROOT / name).read_text(encoding="utf-8").lower()
        assert "piper" not in content, name
        assert "faster-whisper" not in content, name
        assert "requirements-voice" not in content, name


def test_importing_voice_loads_no_speech_library() -> None:
    code = (
        "import sys, openweight_platform.voice.stt, openweight_platform.voice.tts;"
        "assert not {'faster_whisper','piper_tts','av','onnxruntime'} & set(sys.modules)"
    )
    subprocess.run(
        [sys.executable, "-c", code],
        check=True,
        env={"PYTHONPATH": str(ROOT / "src")},
        timeout=30,
    )
