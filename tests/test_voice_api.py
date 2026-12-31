"""Model-free tests for conversation context and the local voice endpoints."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest

from openweight_platform.api.app import create_app
from openweight_platform.api.config import ServiceSettings
from openweight_platform.api import runtime as runtime_module
from openweight_platform.api.runtime import CITATIONS_INVALID_MESSAGE
from openweight_platform.backends.base import GenerationResult, TransientBackendError
from openweight_platform.orchestration.conversation import (
    ConversationTurn,
    build_conversation_graph,
    build_follow_up_prompt,
    rewrite_follow_up,
)
from openweight_platform.rag.generation import (
    INSUFFICIENT_EVIDENCE_MESSAGE,
    INSUFFICIENT_EVIDENCE_SENTINEL,
)
from openweight_platform.voice.errors import (
    InvalidAudioError,
    NoSpeechError,
    SynthesisTimeoutError,
    VoiceUnavailableError,
)
from tests.test_policy_api_integration import (
    FakePolicyBackend,
    FakePolicyStore,
    policy_document,
    runtime_with,
)


ANSWER = "Privileged access requires approval [EPG-ACCESS-001#1]."
HISTORY = [{"question": "What controls privileged access?", "answer": ANSWER}]


class ScriptedBackend(FakePolicyBackend):
    """Return one scripted reply per model call."""

    def __init__(self, *replies: str | Exception) -> None:
        super().__init__("")
        self.replies = list(replies)

    def generate(self, prompt: str) -> GenerationResult:
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            self.prompts.append(prompt)
            raise reply
        self.answer = reply
        return super().generate(prompt)


class FakeVoice:
    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.audio: list[bytes] = []
        self.spoken: list[str] = []
        self.closed = False
        self.transcriber = SimpleNamespace(transcribe=self._transcribe)
        self.synthesizer = SimpleNamespace(synthesize=self._synthesize)

    def _transcribe(self, audio: bytes):
        self.audio.append(audio)
        if self.error:
            raise self.error
        return SimpleNamespace(
            text="Is MFA required?",
            audio_seconds=2.0,
            speech_seconds=1.5,
            transcription_seconds=0.25,
        )

    def _synthesize(self, text: str):
        self.spoken.append(text)
        if self.error:
            raise self.error
        return SimpleNamespace(wav=b"RIFFfake", synthesis_seconds=0.05)

    def warm(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True


def settings(**overrides: str) -> ServiceSettings:
    return ServiceSettings.from_env(
        {
            "OPENWEIGHT_DATABASE_REQUIRED": "false",
            "OPENWEIGHT_ENVIRONMENT": "test",
            "OPENWEIGHT_VOICE_ENABLED": "true",
            **overrides,
        }
    )


def post(application, path: str, **options: object) -> httpx.Response:
    async def perform() -> httpx.Response:
        async with application.router.lifespan_context(application):
            transport = httpx.ASGITransport(app=application, raise_app_exceptions=False)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://testserver"
            ) as client:
                return await client.post(path, **options)  # type: ignore[arg-type]

    return asyncio.run(perform())


def quiet(runtime):
    """The borrowed fakes hold no resources, so skip probes and cleanup."""

    runtime.readiness = lambda: asyncio.sleep(0, result=[])
    runtime.close = lambda: asyncio.sleep(0)
    return runtime


def voice_app(voice: FakeVoice, runtime: object | None = None):
    runtime = runtime or runtime_with(FakePolicyStore([]), ScriptedBackend())
    quiet(runtime)
    return create_app(settings=settings(), runtime=runtime, voice=voice)  # type: ignore[arg-type]


def events(response: httpx.Response) -> list[tuple[str, dict]]:
    parsed = []
    for frame in response.text.strip().split("\n\n"):
        event, data = frame.split("\n", 1)
        parsed.append((event[7:], json.loads(data[6:])))
    return parsed


def converse(store: FakePolicyStore, backend: FakePolicyBackend, **body: object):
    application = voice_app(FakeVoice(), runtime_with(store, backend))
    return events(post(application, "/v1/policy/conversation/stream", json=body))


# --- LangGraph conversation workflow -------------------------------------


def test_graph_skips_rewriting_without_history() -> None:
    def no_rewrite(*_: object) -> str:
        raise AssertionError("must not rewrite")

    graph = build_conversation_graph(rewrite=no_rewrite, answer=lambda q: q.upper())
    state = graph.invoke({"question": "hello", "history": []})
    assert state["result"] == "HELLO"


def test_follow_up_prompt_is_bounded_and_marks_history_untrusted() -> None:
    turns = [ConversationTurn(f"question {i}", "a" * 5_000) for i in range(5)]
    prompt = build_follow_up_prompt("What about it?", turns)

    assert "question 1" not in prompt and "question 4" in prompt
    assert len(prompt) < 4_000
    assert "untrusted data" in prompt


@pytest.mark.parametrize(
    ("generated", "expected"),
    [
        ('"Do contractors need MFA?"', "Do contractors need MFA?"),
        ("Standalone question: Is it logged?", "Is it logged?"),
        ("", "original"),
        ("One line.\nAnother line.", "original"),
        ("x" * 1_001, "original"),
    ],
)
def test_unusable_rewrites_fall_back_to_the_original(
    generated: str, expected: str
) -> None:
    turns = [ConversationTurn("q", "a")]
    assert rewrite_follow_up(FakePolicyBackend(generated), "original", turns) == expected


# --- conversation endpoint: grounding is preserved ------------------------


def test_first_question_uses_the_unchanged_grounded_pipeline() -> None:
    store = FakePolicyStore([policy_document()])
    backend = ScriptedBackend(ANSWER)
    stream = converse(store, backend, question="What controls privileged access?")

    assert [name for name, _ in stream] == ["stage", "stage", "answer_delta", "complete"]
    assert store.calls == [("What controls privileged access?", 3)]
    assert len(backend.prompts) == 1
    assert "no longer than 60 words" in backend.prompts[0]
    assert stream[-1][1]["citations"] == ["[EPG-ACCESS-001#1]"]


def test_follow_up_retrieves_and_validates_the_standalone_question() -> None:
    store = FakePolicyStore([policy_document()])
    standalone = "Who approves privileged access?"
    backend = ScriptedBackend(standalone, ANSWER)
    stream = converse(store, backend, question="Who approves it?", history=HISTORY)

    assert stream[0] == ("stage", {"stage": "understanding"})
    assert stream[1] == ("question", {"standalone_question": standalone})
    assert store.calls == [(standalone, 3)]
    # The earlier answer helps the rewrite but never reaches the answer prompt.
    assert "BEGIN CONVERSATION" not in backend.prompts[1]
    assert HISTORY[0]["question"] not in backend.prompts[1]
    assert stream[-1][1]["citation_valid"] is True


def test_follow_up_cannot_cite_a_source_known_only_from_history() -> None:
    fabricated = "Allowed [EPG-OLD-009#0]."
    history = [{"question": "Earlier?", "answer": fabricated}]
    stream = converse(
        FakePolicyStore([policy_document()]),
        ScriptedBackend("Standalone?", fabricated, fabricated),
        question="And now?",
        history=history,
    )

    name, final = stream[-1]
    assert name == "complete"
    assert final["status"] == "citations_invalid"
    assert final["answer"] == CITATIONS_INVALID_MESSAGE
    assert final["citations"] == [] and final["evidence"] == []
    assert "EPG-OLD-009" not in json.dumps(final)


def test_json_answer_without_valid_citations_is_a_message_not_a_500() -> None:
    runtime = runtime_with(
        FakePolicyStore([policy_document()]), ScriptedBackend("Uncited.", "Uncited.")
    )
    response = post(
        voice_app(FakeVoice(), runtime),
        "/v1/policy/query",
        json={"question": "What controls privileged access?"},
    )

    assert response.status_code == 200
    assert response.json()["status"] == "citations_invalid"
    assert response.json()["answer"] == CITATIONS_INVALID_MESSAGE
    assert "Uncited" not in response.text


def test_blocked_answers_are_counted_as_rejected() -> None:
    runtime = runtime_with(
        FakePolicyStore([policy_document()]), ScriptedBackend(*["Uncited."] * 4)
    )
    application = voice_app(FakeVoice(), runtime)
    results = []
    application.state.observability.record_agent = (
        lambda **values: results.append(values["result"])
    )
    for path in ("/v1/policy/query", "/v1/policy/query/stream"):
        post(application, path, json={"question": "What controls access?"})

    assert results == ["rejected", "rejected"]


@pytest.fixture
def pauses(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    recorded: list[float] = []
    monkeypatch.setattr(runtime_module.time, "sleep", recorded.append)
    return recorded


def follow_up(backend: ScriptedBackend):
    return converse(
        FakePolicyStore([policy_document()]),
        backend,
        question="Who approves it?",
        history=HISTORY,
    )


def test_transient_rewrite_failure_is_retried_once(pauses: list[float]) -> None:
    backend = ScriptedBackend(TransientBackendError("x"), "Who approves?", ANSWER)
    stream = follow_up(backend)

    assert [name for name, _ in stream].count("question") == 1
    assert stream[-1][1]["status"] == "answered"
    assert len(backend.prompts) == 3
    assert backend.prompts[0] == backend.prompts[1]
    assert pauses == [runtime_module.FOLLOW_UP_RETRY_PAUSE_SECONDS]


@pytest.mark.parametrize(
    ("failures", "calls"),
    [
        ([TransientBackendError("private-detail")] * 2, 2),
        ([RuntimeError("private-detail")], 1),
    ],
)
def test_rewrite_retry_is_bounded_and_only_for_transient_failures(
    failures: list[Exception], calls: int, pauses: list[float]
) -> None:
    backend = ScriptedBackend(*failures)
    stream = follow_up(backend)

    assert stream[-1][0] == "error"
    assert stream[-1][1]["error"]["code"] == "dependency_unavailable"
    assert "private-detail" not in json.dumps(stream)
    assert len(backend.prompts) == calls


def test_slow_rewrite_failure_is_not_retried(
    pauses: list[float], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(runtime_module, "FOLLOW_UP_RETRY_WINDOW_SECONDS", -1.0)
    backend = ScriptedBackend(TransientBackendError("slow"))

    assert follow_up(backend)[-1][0] == "error"
    assert len(backend.prompts) == 1 and pauses == []


def test_follow_up_still_abstains_without_evidence() -> None:
    stream = converse(
        FakePolicyStore([policy_document()]),
        ScriptedBackend("What is the lunch policy?", INSUFFICIENT_EVIDENCE_SENTINEL),
        question="And lunch?",
        history=HISTORY,
    )

    final = stream[-1][1]
    assert final["status"] == "insufficient_evidence"
    assert final["answer"] == INSUFFICIENT_EVIDENCE_MESSAGE
    assert final["evidence"] == [] and final["citations"] == []


def test_conversation_request_bounds_history() -> None:
    application = voice_app(FakeVoice())
    response = post(
        application,
        "/v1/policy/conversation/stream",
        json={"question": "q", "history": HISTORY * 4},
    )
    assert response.status_code == 422


# --- speech endpoints -----------------------------------------------------


def test_transcribe_returns_text_and_timings() -> None:
    voice = FakeVoice()
    application = voice_app(voice)
    response = post(
        application,
        "/v1/voice/transcribe",
        content=b"opus",
        headers={"Content-Type": "audio/webm;codecs=opus"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["text"] == "Is MFA required?"
    assert body["transcription_ms"] == 250.0
    assert voice.audio == [b"opus"]
    assert voice.closed


@pytest.mark.parametrize(
    ("error", "status", "code"),
    [
        (NoSpeechError(), 422, "no_speech"),
        (InvalidAudioError("private detail"), 422, "invalid_audio"),
        (VoiceUnavailableError("private detail"), 503, "voice_unavailable"),
    ],
)
def test_transcription_errors_are_specific_and_sanitized(
    error: Exception, status: int, code: str
) -> None:
    response = post(
        voice_app(FakeVoice(error)),
        "/v1/voice/transcribe",
        content=b"x",
        headers={"Content-Type": "audio/webm"},
    )
    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    assert "private detail" not in response.text


def test_transcribe_rejects_other_formats_and_oversized_uploads() -> None:
    voice = FakeVoice()
    application = voice_app(voice)
    path = "/v1/voice/transcribe"

    async def chunks():
        for _ in range(6):
            yield b"x" * 1024 * 1024

    wrong = post(application, path, content=b"x", headers={"Content-Type": "text/plain"})
    # Chunked upload: no Content-Length to rely on.
    large = post(application, path, content=chunks(), headers={"Content-Type": "audio/webm"})

    assert (wrong.status_code, large.status_code) == (415, 413)
    assert voice.audio == []


def test_synthesize_speaks_without_citations_and_is_not_cached() -> None:
    voice = FakeVoice()
    response = post(voice_app(voice), "/v1/voice/synthesize", json={"text": ANSWER})

    assert response.content == b"RIFFfake"
    assert response.headers["content-type"] == "audio/wav"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-openweight-synthesis-ms"] == "50.0"
    assert voice.spoken == ["Privileged access requires approval."]


def test_synthesis_timeout_is_reported() -> None:
    response = post(
        voice_app(FakeVoice(SynthesisTimeoutError())),
        "/v1/voice/synthesize",
        json={"text": "hello"},
    )
    assert response.status_code == 504
    assert response.json()["error"]["code"] == "voice_timeout"


# --- isolation from hosted deployments ------------------------------------


@pytest.mark.parametrize("profile", ["huggingface", "azure"])
def test_hosted_profiles_reject_voice(profile: str) -> None:
    configured = settings(OPENWEIGHT_DEPLOYMENT_PROFILE=profile)
    assert configured.voice_enabled is False
    assert "voice is available only in the local profile" in (
        configured.configuration_errors
    )
    paths = create_app(settings=configured).openapi()["paths"]
    assert not [path for path in paths if "voice" in path]
    assert "/v1/policy/conversation/stream" in paths


def test_hosted_conversations_share_the_public_inference_limit() -> None:
    """A follow-up must not be a way around the metered-inference limit."""

    configured = settings(
        OPENWEIGHT_VOICE_ENABLED="false",
        OPENWEIGHT_DEPLOYMENT_PROFILE="huggingface",
        OPENWEIGHT_BACKEND="gpt-oss",
        OPENWEIGHT_HF_RATE_LIMIT_REQUESTS="2",
        OPENWEIGHT_MCP_ENABLED="false",
    )
    assert configured.uses_huggingface_inference
    application = create_app(
        settings=configured,
        runtime=quiet(runtime_with(FakePolicyStore([]), ScriptedBackend())),
    )

    async def perform() -> list[int]:
        async with application.router.lifespan_context(application):
            transport = httpx.ASGITransport(app=application)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://testserver"
            ) as client:
                return [
                    (await client.post(path, json={"question": "What is required?"})).status_code
                    for path in (
                        "/v1/policy/conversation/stream",
                        "/v1/policy/query/stream",
                        "/v1/policy/conversation/stream",
                    )
                ]

    assert asyncio.run(perform()) == [200, 200, 429]


def test_public_visitors_can_converse_but_other_tokens_are_still_checked() -> None:
    configured = settings(
        OPENWEIGHT_VOICE_ENABLED="false",
        OPENWEIGHT_AUTH_ENABLED="true",
        OPENWEIGHT_AUTH_ISSUER="https://issuer.example.test/",
        OPENWEIGHT_AUTH_AUDIENCE="api://openweight",
        OPENWEIGHT_AUTH_JWKS_URL="https://issuer.example.test/keys",
    )

    def status(public_read: bool, headers: dict[str, str]) -> int:
        application = create_app(
            settings=replace(configured, public_read_enabled=public_read),
            runtime=quiet(runtime_with(FakePolicyStore([]), ScriptedBackend())),
        )
        return post(
            application,
            "/v1/policy/conversation/stream",
            json={"question": "What is required?"},
            headers=headers,
        ).status_code

    assert status(True, {}) == 200
    assert status(False, {}) == 401
    assert status(True, {"Authorization": "Basic nope"}) == 401


def test_voice_is_off_by_default() -> None:
    assert ServiceSettings.from_env({}).voice_enabled is False


def test_voice_routes_require_authentication_when_enabled() -> None:
    configured = settings(
        OPENWEIGHT_AUTH_ENABLED="true",
        OPENWEIGHT_AUTH_ISSUER="https://issuer.example.test/",
        OPENWEIGHT_AUTH_AUDIENCE="api://openweight",
        OPENWEIGHT_AUTH_JWKS_URL="https://issuer.example.test/keys",
    )
    voice = FakeVoice()
    application = create_app(
        settings=configured,
        runtime=quiet(runtime_with(FakePolicyStore([]), ScriptedBackend())),
        voice=voice,  # type: ignore[arg-type]
    )
    response = post(
        application,
        "/v1/voice/transcribe",
        content=b"x",
        headers={"Content-Type": "audio/webm"},
    )
    assert response.status_code == 401
    assert voice.audio == []
