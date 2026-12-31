"""Word error rate (WER), the standard speech-recognition accuracy measure."""

from __future__ import annotations

import re


def normalize_words(text: str) -> list[str]:
    """Ignore case, punctuation, and hyphenation, which are not word errors."""

    return re.findall(r"[a-z0-9']+", text.lower().replace("’", "'"))


def word_errors(reference: str, hypothesis: str) -> tuple[int, int]:
    """Return (minimum word edits, reference word count)."""

    expected = normalize_words(reference)
    actual = normalize_words(hypothesis)
    if not expected:
        raise ValueError("reference must contain at least one word")
    # previous[j] is the cheapest way to turn the words so far into actual[:j].
    previous = list(range(len(actual) + 1))
    for row, expected_word in enumerate(expected, start=1):
        current = [row]
        for column, actual_word in enumerate(actual, start=1):
            current.append(
                min(
                    previous[column] + 1,  # deletion
                    current[column - 1] + 1,  # insertion
                    previous[column - 1] + (expected_word != actual_word),
                )
            )
        previous = current
    return previous[-1], len(expected)


def word_error_rate(reference: str, hypothesis: str) -> float:
    """(substitutions + deletions + insertions) / reference words."""

    errors, total = word_errors(reference, hypothesis)
    return errors / total


__all__ = ["normalize_words", "word_error_rate", "word_errors"]
