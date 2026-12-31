"""Voice failures that are safe to describe without exposing audio or text."""

from __future__ import annotations


class VoiceError(Exception):
    """Base class; messages never contain audio, transcripts, or paths."""


class VoiceUnavailableError(VoiceError):
    """A speech package, model, or worker process is unavailable."""


class InvalidAudioError(VoiceError):
    """The supplied audio is empty, too large, too long, or undecodable."""


class NoSpeechError(VoiceError):
    """The audio decoded correctly but contained no recognizable speech."""


class InvalidSpeechTextError(VoiceError):
    """The text cannot be spoken because it is empty or too long."""


class SynthesisTimeoutError(VoiceError):
    """The speech worker exceeded its deadline and was stopped."""
