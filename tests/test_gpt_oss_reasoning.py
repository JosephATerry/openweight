from __future__ import annotations

import pytest

from openweight_platform.backends.gpt_oss import GptOssBackend


class PromptCaptured(Exception):
    pass


class CapturingTokenizer:
    def apply_chat_template(self, messages: object, **options: object) -> object:
        self.messages = messages
        self.options = options
        raise PromptCaptured


def test_low_reasoning_uses_the_template_setting_not_a_system_message() -> None:
    """A system message is filed as developer text and leaves effort at medium."""

    backend = GptOssBackend("fixture")
    tokenizer = CapturingTokenizer()
    backend.model = object()  # type: ignore[assignment]
    backend.tokenizer = tokenizer  # type: ignore[assignment]

    with pytest.raises(PromptCaptured):
        backend.generate("Question")

    assert tokenizer.options["reasoning_effort"] == "low"
    assert tokenizer.messages == [{"role": "user", "content": "Question"}]
