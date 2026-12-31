"""Diagnose and avoid query encoder crashes that depend on the host CPU."""

import os
from collections.abc import MutableMapping
from pathlib import Path


# Read once by PyTorch, oneMKL, and oneDNN, when each one starts.
AVX2_LIMITS = {
    "ATEN_CPU_CAPABILITY": "avx2",
    "MKL_ENABLE_INSTRUCTIONS": "AVX2",
    "ONEDNN_MAX_CPU_ISA": "AVX2",
}

# Instruction families the numerical libraries may choose at run time.
_REPORTED_FEATURES = ("avx2", "avx512f", "avx512_bf16", "amx_bf16")


def limit_cpu_instructions(environ: MutableMapping[str, str] = os.environ) -> None:
    """Keep the encoder's libraries to AVX2. Call before anything imports PyTorch.

    Some Azure hosts kill the encoder with SIGILL (exit code 132). Values that
    are already set win, so an operator can change a limit without a new image.
    """

    for name, value in AVX2_LIMITS.items():
        environ.setdefault(name, value)


def describe_host_cpu(cpuinfo: Path = Path("/proc/cpuinfo")) -> dict[str, str]:
    """Return the CPU model, key features, and active limits, where known."""

    try:
        lines = cpuinfo.read_text(encoding="utf-8").split("\n\n", 1)[0].splitlines()
    except (OSError, UnicodeDecodeError):
        lines = []
    fields = {
        name.strip(): value.strip()
        for name, separator, value in (line.partition(":") for line in lines)
        if separator
    }
    flags = set(fields.get("flags", "").split())
    description = {
        "cpu_model": fields.get("model name", ""),
        "cpu_features": " ".join(name for name in _REPORTED_FEATURES if name in flags),
        "cpu_limits": " ".join(
            f"{name}={os.environ[name]}" for name in AVX2_LIMITS if name in os.environ
        ),
    }
    return {name: value for name, value in description.items() if value}


__all__ = ["AVX2_LIMITS", "describe_host_cpu", "limit_cpu_instructions"]
