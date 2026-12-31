"""The pair of local speech engines used by the API."""

from __future__ import annotations

from openweight_platform.voice.errors import VoiceError
from openweight_platform.voice.stt import WhisperTranscriber
from openweight_platform.voice.tts import PiperSynthesizer


class VoiceService:
    def __init__(
        self,
        transcriber: WhisperTranscriber,
        synthesizer: PiperSynthesizer,
    ) -> None:
        self.transcriber = transcriber
        self.synthesizer = synthesizer

    def warm(self) -> None:
        """Load both engines early; a failure is reported on first use instead."""

        for engine in (self.transcriber, self.synthesizer):
            try:
                engine.load()
            except VoiceError:
                continue

    def close(self) -> None:
        self.transcriber.close()
        self.synthesizer.close()


__all__ = ["VoiceService"]
