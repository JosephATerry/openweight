"""Describe the host CPU, to diagnose crashes that depend on the machine."""

from pathlib import Path


# Instruction families the numerical libraries may choose at run time.
_REPORTED_FEATURES = ("avx2", "avx512f", "avx512_bf16", "amx_bf16")


def describe_host_cpu(cpuinfo: Path = Path("/proc/cpuinfo")) -> dict[str, str]:
    """Return the CPU model and key features, or nothing if they are unreadable."""

    try:
        lines = cpuinfo.read_text(encoding="utf-8").split("\n\n", 1)[0].splitlines()
    except (OSError, UnicodeDecodeError):
        return {}
    fields = {
        name.strip(): value.strip()
        for name, separator, value in (line.partition(":") for line in lines)
        if separator
    }
    flags = set(fields.get("flags", "").split())
    description = {
        "cpu_model": fields.get("model name", ""),
        "cpu_features": " ".join(name for name in _REPORTED_FEATURES if name in flags),
    }
    return {name: value for name, value in description.items() if value}


__all__ = ["describe_host_cpu"]
