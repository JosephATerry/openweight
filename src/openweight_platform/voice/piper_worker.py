"""Standalone Piper process: JSON lines in, framed WAV audio out.

Piper is GPL-3.0 and optional, so only this script imports it, and it always
runs as a separate process. Each reply is one JSON header line followed by
exactly ``bytes`` bytes of WAV data.
"""

from __future__ import annotations

import io
import json
import os
import sys
import wave


def main(model_path: str) -> int:
    # Keep the protocol channel private: stray library prints go to stderr.
    replies = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)

    from piper_tts import PiperVoice, SynthesisConfig

    voice = PiperVoice.load(model_path)
    config = SynthesisConfig(sentence_silence=0.2)

    def reply(header: dict[str, object], payload: bytes = b"") -> None:
        replies.write(json.dumps(header).encode() + b"\n" + payload)
        replies.flush()

    reply({"ok": True, "bytes": 0})
    for line in sys.stdin.buffer:
        try:
            output = io.BytesIO()
            with wave.open(output, "wb") as wav:
                voice.synthesize_wav(json.loads(line)["text"], wav, syn_config=config)
            payload = output.getvalue()
        except Exception:
            reply({"ok": False, "bytes": 0})
        else:
            reply({"ok": True, "bytes": len(payload)}, payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1]))
