"""Turn a validated written answer into text that sounds natural aloud.

This affects speech only. The written answer, its citations, and its evidence
are never changed.
"""

from __future__ import annotations

import re


_CITATION = re.compile(r"\s*\[[A-Za-z0-9][A-Za-z0-9_-]*#\d+\]")
_LINK = re.compile(r"\[([^\]\n]+)\]\([^)\n]*\)")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s+")
_LIST_ITEM = re.compile(r"^\s*(?:[-*+•]|\d+[.)])\s+")
_EMPHASIS = re.compile(r"(\*\*|__|`|(?<!\w)[*_](?=\S)|(?<=\S)[*_](?!\w))")
_SENTENCE_END = (".", "!", "?", ":", ";")


def to_speech_text(answer: str) -> str:
    """Remove citation IDs and Markdown markers, keeping every spoken word."""

    spoken: list[str] = []
    for raw_line in answer.splitlines():
        line = _CITATION.sub("", raw_line)
        line = _LINK.sub(r"\1", line)
        line = _HEADING.sub("", line)
        line = _LIST_ITEM.sub("", line)
        line = _EMPHASIS.sub("", line)
        line = re.sub(r"\s+", " ", line).strip()
        line = re.sub(r"\s+([.,;:!?])", r"\1", line)
        if not re.search(r"\w", line):
            continue
        # A bullet or heading without punctuation still needs a spoken pause.
        spoken.append(line if line.endswith(_SENTENCE_END) else f"{line}.")
    return " ".join(spoken)


__all__ = ["to_speech_text"]
