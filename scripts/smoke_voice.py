#!/usr/bin/env python3
"""Speak synthetic questions with Piper, then transcribe them with Whisper.

Synthesized speech is cleaner than a person at a microphone, so the word error
rate printed here is a best case, not an estimate of real-world accuracy.
"""

from __future__ import annotations

import argparse
import io
import statistics
import time
import wave
from pathlib import Path

from openweight_platform.voice.errors import NoSpeechError
from openweight_platform.voice.evaluation import word_errors
from openweight_platform.voice.stt import WhisperTranscriber
from openweight_platform.voice.tts import PiperSynthesizer


ROOT = Path(__file__).resolve().parents[1]
MODELS = ROOT / "models/voice"
QUESTIONS = (
    "What policy evidence is required before approving privileged access?",
    "Summarize the MFA requirements for contractor access.",
    "Which controls govern time bounded access requests?",
    "Who must approve an emergency production deployment?",
    "Can a vendor export customer data to an external system?",
    "How long may a contractor keep payroll system access?",
)


def to_webm_opus(wav: bytes) -> bytes:
    """Re-encode as WebM/Opus, the format Chromium's MediaRecorder produces."""

    import av

    output = io.BytesIO()
    with av.open(io.BytesIO(wav)) as source, av.open(output, "w", format="webm") as sink:
        stream = sink.add_stream("libopus", rate=48_000, layout="mono")
        resampler = av.AudioResampler(format="flt", layout="mono", rate=48_000)
        for frame in source.decode(audio=0):
            for resampled in resampler.resample(frame):
                sink.mux(stream.encode(resampled))
        for resampled in resampler.resample(None):
            sink.mux(stream.encode(resampled))
        sink.mux(stream.encode(None))
    return output.getvalue()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", nargs="+", default=["base.en", "small.en"])
    arguments = parser.parse_args()

    speaker = PiperSynthesizer(
        MODELS / "piper/en/en_US/ljspeech/medium/en_US-ljspeech-medium.onnx"
    )
    try:
        started = time.perf_counter()
        speaker.load()
        print(f"piper load: {time.perf_counter() - started:.2f}s")
        spoken = [speaker.synthesize(question) for question in QUESTIONS]
    finally:
        speaker.close()
    times = [item.synthesis_seconds for item in spoken]
    print(
        f"piper: median {statistics.median(times):.2f}s, max {max(times):.2f}s "
        f"for {statistics.median(i.audio_seconds for i in spoken):.1f}s median audio"
    )
    clips = [to_webm_opus(item.wav) for item in spoken]
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16_000)
        wav.writeframes(b"\x00\x00" * 32_000)
    silence = buffer.getvalue()

    failed = False
    for name in arguments.models:
        listener = WhisperTranscriber(MODELS / f"faster-whisper-{name}")
        started = time.perf_counter()
        listener.load()
        load_seconds = time.perf_counter() - started
        listener.transcribe(clips[0])  # warm-up, excluded from the numbers
        latencies: list[float] = []
        errors = words = 0
        for question, clip in zip(QUESTIONS, clips, strict=True):
            for _ in range(3):
                started = time.perf_counter()
                result = listener.transcribe(clip)
                latencies.append(time.perf_counter() - started)
            wrong, total = word_errors(question, result.text)
            errors += wrong
            words += total
            if wrong:
                print(f"  {name}: expected {question!r}, heard {result.text!r}")
        try:
            listener.transcribe(silence)
            silence_ok = False
        except NoSpeechError:
            silence_ok = True
        failed |= not silence_ok
        print(
            f"whisper {name}: load {load_seconds:.2f}s, "
            f"decode+transcribe median {statistics.median(latencies):.2f}s, "
            f"max {max(latencies):.2f}s (n={len(latencies)}), "
            f"synthetic WER {errors}/{words} = {errors / words:.1%}, "
            f"silence rejected: {silence_ok}"
        )
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
