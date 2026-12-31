"""Local text-to-speech through an isolated, restartable Piper process."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import threading
import time
import wave
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from openweight_platform.voice.errors import (
    InvalidSpeechTextError,
    SynthesisTimeoutError,
    VoiceUnavailableError,
)


DEFAULT_MAX_TEXT_CHARACTERS = 4_000
_MAX_REPLY_BYTES = 64 * 1024 * 1024


@dataclass(frozen=True)
class SynthesizedSpeech:
    wav: bytes
    audio_seconds: float
    synthesis_seconds: float


class PiperSynthesizer:
    """Keep one Piper process warm; replace it after a crash or timeout."""

    def __init__(
        self,
        model_path: str | Path,
        *,
        timeout_seconds: float = 30.0,
        startup_timeout_seconds: float = 30.0,
        max_text_characters: int = DEFAULT_MAX_TEXT_CHARACTERS,
        command: Sequence[str] | None = None,
    ) -> None:
        self._model_path = Path(model_path)
        self._timeout = timeout_seconds
        self._startup_timeout = startup_timeout_seconds
        self._max_text_characters = max_text_characters
        self._command = list(command) if command is not None else [
            sys.executable,
            "-I",
            str(Path(__file__).with_name("piper_worker.py")),
            str(self._model_path),
        ]
        self._process: subprocess.Popen[bytes] | None = None
        self._lock = threading.Lock()

    def load(self) -> None:
        with self._lock:
            self._ensure_process()

    def _ensure_process(self) -> subprocess.Popen[bytes]:
        if self._process is not None and self._process.poll() is None:
            return self._process
        self._stop()
        if not self._model_path.is_file():
            raise VoiceUnavailableError("speech synthesis model is missing")
        try:
            self._process = subprocess.Popen(
                self._command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                # The worker needs no credentials, so it inherits none.
                env={"PATH": os.environ.get("PATH", ""), "LANG": "C.UTF-8"},
            )
        except OSError as error:
            raise VoiceUnavailableError("speech worker could not start") from error
        self._exchange(self._process, None, self._startup_timeout)
        return self._process

    def _exchange(
        self,
        process: subprocess.Popen[bytes],
        text: str | None,
        timeout: float,
    ) -> bytes:
        """Send one request and read one reply, killing the worker if it stalls."""

        assert process.stdin is not None and process.stdout is not None
        expired = threading.Event()

        def expire() -> None:
            expired.set()
            process.kill()

        timer = threading.Timer(timeout, expire)
        timer.daemon = True
        timer.start()
        try:
            if text is not None:
                process.stdin.write(json.dumps({"text": text}).encode() + b"\n")
                process.stdin.flush()
            header = json.loads(process.stdout.readline())
            size = int(header["bytes"])
            if not 0 <= size <= _MAX_REPLY_BYTES:
                raise ValueError("invalid reply size")
            payload = process.stdout.read(size)
            if len(payload) != size:
                raise EOFError
        except (OSError, EOFError, ValueError, KeyError, TypeError) as error:
            self._stop()
            if expired.is_set():
                raise SynthesisTimeoutError("speech synthesis timed out") from error
            raise VoiceUnavailableError("speech worker stopped") from error
        finally:
            timer.cancel()
        if not header.get("ok"):
            raise VoiceUnavailableError("speech synthesis failed")
        return payload

    def synthesize(self, text: str) -> SynthesizedSpeech:
        normalized = " ".join(text.split())
        if not normalized:
            raise InvalidSpeechTextError("speech text is empty")
        if len(normalized) > self._max_text_characters:
            raise InvalidSpeechTextError("speech text is too long")
        with self._lock:
            process = self._ensure_process()
            started = time.perf_counter()
            wav = self._exchange(process, normalized, self._timeout)
            elapsed = time.perf_counter() - started
        try:
            with wave.open(io.BytesIO(wav)) as audio:
                seconds = audio.getnframes() / audio.getframerate()
        except (wave.Error, EOFError, ZeroDivisionError) as error:
            raise VoiceUnavailableError("speech worker returned no audio") from error
        return SynthesizedSpeech(
            wav=wav,
            audio_seconds=seconds,
            synthesis_seconds=elapsed,
        )

    def _stop(self) -> None:
        process, self._process = self._process, None
        if process is None:
            return
        process.kill()
        process.wait()
        for stream in (process.stdin, process.stdout):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass

    def close(self) -> None:
        with self._lock:
            self._stop()


__all__ = ["PiperSynthesizer", "SynthesizedSpeech"]
