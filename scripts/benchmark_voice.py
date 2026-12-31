#!/usr/bin/env python3
"""Measure one spoken conversation through the running local voice API.

Piper speaks each synthetic question, so this needs no microphone. "Total" runs
from the end of the recording to the moment playable speech is available. It
excludes browser work and the silence hands-free mode waits for.
"""

from __future__ import annotations

import argparse
import json
import statistics
import time

import httpx


CONVERSATIONS = (
    (
        "What is required before approving privileged infrastructure access?",
        "Who has to approve it?",
    ),
    (
        "What are the MFA requirements for security training?",
        "What is the weather in Paris tomorrow?",
    ),
)
COLUMNS = ("transcribe", "first_text", "answer", "synthesize", "total")


def speak(client: httpx.Client, text: str) -> bytes:
    response = client.post("/v1/voice/synthesize", json={"text": text})
    response.raise_for_status()
    return response.content


def turn(client: httpx.Client, question: str, history: list[dict]) -> dict:
    recording = speak(client, question)
    started = time.perf_counter()
    response = client.post(
        "/v1/voice/transcribe", content=recording, headers={"Content-Type": "audio/wav"}
    )
    response.raise_for_status()
    heard = response.json()["text"]
    transcribed = time.perf_counter()

    standalone = heard
    first_text = result = None
    event = ""
    with client.stream(
        "POST", "/v1/policy/conversation/stream", json={"question": heard, "history": history}
    ) as stream:
        stream.raise_for_status()
        for line in stream.iter_lines():
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                payload = json.loads(line[5:])
                if event == "question":
                    standalone = payload["standalone_question"]
                elif event == "answer_delta" and first_text is None:
                    first_text = time.perf_counter()
                elif event == "complete":
                    result = payload
                elif event == "error":
                    raise SystemExit(f"{question!r} failed: {payload['error']['code']}")
    if result is None:
        raise SystemExit(f"{question!r} ended without a result")
    answered = time.perf_counter()
    speak(client, result["answer"])
    finished = time.perf_counter()
    return {
        "heard": heard,
        "standalone": standalone,
        "result": result,
        "transcribe": transcribed - started,
        "first_text": (first_text - transcribed) if first_text else None,
        "answer": answered - transcribed,
        "synthesize": finished - answered,
        "total": finished - started,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8000")
    parser.add_argument("--rounds", type=int, default=1)
    parser.add_argument("--quiet", action="store_true", help="omit answers")
    arguments = parser.parse_args()

    turns: list[dict] = []
    with httpx.Client(base_url=arguments.url, timeout=300) as client:
        for _ in range(arguments.rounds):
            for questions in CONVERSATIONS:
                history: list[dict] = []
                for question in questions:
                    item = turn(client, question, history)
                    turns.append(item)
                    result = item["result"]
                    history.append({"question": question, "answer": result["answer"]})
                    if not arguments.quiet:
                        print(f"\nheard:      {item['heard']}")
                        print(f"standalone: {item['standalone']}")
                        print(f"{result['status']} {result['citations']}")
                        print(result["answer"])
                    print(
                        "  ".join(
                            f"{name}={item[name]:.2f}s"
                            for name in COLUMNS
                            if item[name] is not None
                        ),
                        flush=True,
                    )
    print(f"\n{len(turns)} turns; first turn includes model loading if cold")
    for name in COLUMNS:
        values = [item[name] for item in turns if item[name] is not None]
        print(f"{name:<11} median {statistics.median(values):.2f}s  max {max(values):.2f}s")


if __name__ == "__main__":
    main()
