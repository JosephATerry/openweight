"""Bounded local speech-to-text with Faster-Whisper."""

from __future__ import annotations

import io
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from openweight_platform.voice.errors import (
    InvalidAudioError,
    NoSpeechError,
    VoiceUnavailableError,
)


SAMPLE_RATE = 16_000
DEFAULT_MAX_AUDIO_BYTES = 5 * 1024 * 1024
DEFAULT_MAX_AUDIO_SECONDS = 60.0


@dataclass(frozen=True)
class Transcription:
    text: str
    audio_seconds: float
    speech_seconds: float
    transcription_seconds: float


def decode_audio(data: bytes, max_seconds: float) -> Any:
    """Decode browser audio to 16 kHz mono, stopping once it is too long.

    Decoding incrementally matters: a small compressed file can expand to
    hours of audio, so the upload size alone does not bound memory.
    """

    try:
        import av
        import numpy as np
    except ImportError as error:
        raise VoiceUnavailableError("speech packages are not installed") from error

    limit = int(max_seconds * SAMPLE_RATE)
    pieces: list[Any] = []
    total = 0
    try:
        with av.open(io.BytesIO(data), mode="r") as container:
            resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
            for source in container.decode(audio=0):
                for frame in resampler.resample(source):
                    pieces.append(frame.to_ndarray().reshape(-1))
                    total += pieces[-1].size
                if total > limit:
                    raise InvalidAudioError("audio is too long")
            for frame in resampler.resample(None):
                pieces.append(frame.to_ndarray().reshape(-1))
                total += pieces[-1].size
    except InvalidAudioError:
        raise
    except Exception as error:
        raise InvalidAudioError("audio could not be decoded") from error
    if total > limit:
        raise InvalidAudioError("audio is too long")
    if not total:
        raise InvalidAudioError("audio is empty")
    return np.concatenate(pieces).astype(np.float32) / 32768.0


def _load_whisper(model_path: str, cpu_threads: int) -> Any:
    try:
        from faster_whisper import WhisperModel
    except ImportError as error:
        raise VoiceUnavailableError("speech packages are not installed") from error
    return WhisperModel(
        model_path,
        device="cpu",
        compute_type="int8",
        cpu_threads=cpu_threads,
        local_files_only=True,
    )


class WhisperTranscriber:
    """Lazily loaded, one-at-a-time transcription that stores nothing."""

    def __init__(
        self,
        model_path: str | Path,
        *,
        cpu_threads: int = 8,
        max_audio_bytes: int = DEFAULT_MAX_AUDIO_BYTES,
        max_audio_seconds: float = DEFAULT_MAX_AUDIO_SECONDS,
        loader: Callable[[str, int], Any] = _load_whisper,
        decoder: Callable[[bytes, float], Any] = decode_audio,
    ) -> None:
        self._model_path = Path(model_path)
        self._cpu_threads = cpu_threads
        self._max_audio_bytes = max_audio_bytes
        self._max_audio_seconds = max_audio_seconds
        self._loader = loader
        self._decoder = decoder
        self._model: Any | None = None
        self._lock = threading.Lock()

    def load(self) -> None:
        with self._lock:
            self._ensure_model()

    def _ensure_model(self) -> Any:
        if self._model is None:
            # A missing path would otherwise be treated as a Hub model name.
            if not self._model_path.is_dir():
                raise VoiceUnavailableError("speech recognition model is missing")
            try:
                self._model = self._loader(str(self._model_path), self._cpu_threads)
            except VoiceUnavailableError:
                raise
            except Exception as error:
                raise VoiceUnavailableError(
                    "speech recognition model could not be loaded"
                ) from error
        return self._model

    def transcribe(self, data: bytes) -> Transcription:
        if not data:
            raise InvalidAudioError("audio is empty")
        if len(data) > self._max_audio_bytes:
            raise InvalidAudioError("audio is too large")
        samples = self._decoder(data, self._max_audio_seconds)
        with self._lock:
            model = self._ensure_model()
            started = time.perf_counter()
            try:
                # vad_filter removes silence first; Whisper can otherwise
                # invent words when it is given audio without speech.
                segments, info = model.transcribe(
                    samples,
                    language="en",
                    vad_filter=True,
                    condition_on_previous_text=False,
                )
                # Segments are lazy: the real work happens in this loop.
                text = " ".join(segment.text.strip() for segment in segments).strip()
            except Exception as error:
                raise VoiceUnavailableError("speech recognition failed") from error
            elapsed = time.perf_counter() - started
        if not text:
            raise NoSpeechError("no speech was recognized")
        return Transcription(
            text=text,
            audio_seconds=float(info.duration),
            speech_seconds=float(info.duration_after_vad),
            transcription_seconds=elapsed,
        )

    def close(self) -> None:
        with self._lock:
            self._model = None


__all__ = ["Transcription", "WhisperTranscriber", "decode_audio"]
