"""Local-only voice endpoints. Registered only when voice is enabled."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable, Sequence
from typing import Any

from fastapi import FastAPI, Request, Response
from fastapi.responses import StreamingResponse

from openweight_platform.api.contracts import (
    ApiErrorResponse,
    ConversationQueryRequest,
    SpeechRequest,
    TranscriptionResponse,
)
from openweight_platform.api.errors import (
    AudioTooLargeError,
    InvalidAudioInputError,
    InvalidRequestError,
    NoSpeechDetectedError,
    ServiceError,
    UnsupportedAudioError,
    VoiceDependencyError,
    VoiceTimeoutError,
)
from openweight_platform.orchestration.conversation import ConversationTurn
from openweight_platform.voice.errors import (
    InvalidAudioError,
    InvalidSpeechTextError,
    NoSpeechError,
    SynthesisTimeoutError,
    VoiceError,
)
from openweight_platform.voice.service import VoiceService
from openweight_platform.voice.speech_text import to_speech_text
from openweight_platform.voice.stt import DEFAULT_MAX_AUDIO_BYTES


AUDIO_MEDIA_TYPES = frozenset(
    {"audio/webm", "audio/ogg", "audio/mp4", "audio/wav", "audio/x-wav"}
)
SYNTHESIS_MS_HEADER = "X-OpenWeight-Synthesis-Ms"


def _public_error(error: VoiceError) -> ServiceError:
    if isinstance(error, NoSpeechError):
        return NoSpeechDetectedError()
    if isinstance(error, InvalidAudioError):
        return InvalidAudioInputError()
    if isinstance(error, InvalidSpeechTextError):
        return InvalidRequestError()
    if isinstance(error, SynthesisTimeoutError):
        return VoiceTimeoutError()
    return VoiceDependencyError()


async def _read_audio(request: Request) -> bytes:
    """Read the raw body, stopping at the limit instead of trusting headers."""

    media_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if media_type not in AUDIO_MEDIA_TYPES:
        raise UnsupportedAudioError
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > DEFAULT_MAX_AUDIO_BYTES:
            raise AudioTooLargeError
    return bytes(body)


def register_voice_routes(
    application: FastAPI,
    *,
    voice: VoiceService,
    query_dependencies: Sequence[Any],
    speech_dependencies: Sequence[Any],
    policy_events: Callable[[Request, AsyncIterator[Any]], StreamingResponse],
    request_id: Callable[[Request], str],
) -> None:
    errors: dict[int | str, dict[str, Any]] = {
        code: {"model": ApiErrorResponse} for code in (413, 415, 422, 503, 504)
    }

    @application.post(
        "/v1/voice/transcribe",
        tags=["voice"],
        summary="Transcribe one short recording locally",
        response_model=TranscriptionResponse,
        responses=errors,
        dependencies=list(speech_dependencies),
    )
    async def transcribe(request: Request) -> TranscriptionResponse:
        request.state.operation = "voice_transcription"
        audio = await _read_audio(request)
        try:
            result = await asyncio.to_thread(voice.transcriber.transcribe, audio)
        except VoiceError as error:
            raise _public_error(error) from error
        return TranscriptionResponse(
            request_id=request_id(request),
            text=result.text,
            audio_seconds=round(result.audio_seconds, 3),
            speech_seconds=round(result.speech_seconds, 3),
            transcription_ms=round(result.transcription_seconds * 1_000, 1),
        )

    @application.post(
        "/v1/voice/synthesize",
        tags=["voice"],
        summary="Speak one written answer locally",
        response_class=Response,
        responses={200: {"content": {"audio/wav": {}}}, **errors},
        dependencies=list(speech_dependencies),
    )
    async def synthesize(body: SpeechRequest, request: Request) -> Response:
        request.state.operation = "voice_synthesis"
        try:
            speech = await asyncio.to_thread(
                voice.synthesizer.synthesize, to_speech_text(body.text)
            )
        except VoiceError as error:
            raise _public_error(error) from error
        return Response(
            content=speech.wav,
            media_type="audio/wav",
            headers={
                "Cache-Control": "no-store",
                SYNTHESIS_MS_HEADER: f"{speech.synthesis_seconds * 1_000:.1f}",
            },
        )

    @application.post(
        "/v1/voice/query/stream",
        tags=["voice"],
        summary="Stream one grounded answer that may follow up on recent turns",
        response_class=StreamingResponse,
        dependencies=list(query_dependencies),
    )
    async def conversation_query(
        body: ConversationQueryRequest, request: Request
    ) -> StreamingResponse:
        platform = request.app.state.runtime
        return policy_events(
            request,
            platform.stream_conversation(
                body.question,
                [ConversationTurn(t.question, t.answer) for t in body.history],
                request_id=request_id(request),
            ),
        )


__all__ = ["register_voice_routes"]
