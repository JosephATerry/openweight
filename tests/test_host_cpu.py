from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
from pathlib import Path

import pytest

from openweight_platform.api.host_cpu import (
    AVX2_LIMITS,
    describe_host_cpu,
    limit_cpu_instructions,
)
from openweight_platform.api.logging import SafeJsonFormatter


@pytest.fixture(autouse=True)
def no_inherited_limits(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in AVX2_LIMITS:
        monkeypatch.delenv(name, raising=False)


def test_reports_the_model_and_only_the_relevant_features(tmp_path: Path) -> None:
    cpuinfo = tmp_path / "cpuinfo"
    cpuinfo.write_text(
        "processor\t: 0\nmodel name\t: Example CPU @ 2.00GHz\n"
        "flags\t\t: fpu amx_bf16 avx2 avx512f avx512_bf16 hypervisor\n\n"
        "processor\t: 1\nmodel name\t: Ignored\nflags\t\t: fpu\n",
        encoding="utf-8",
    )

    description = describe_host_cpu(cpuinfo)

    assert description == {
        "cpu_model": "Example CPU @ 2.00GHz",
        "cpu_features": "avx2 avx512f avx512_bf16 amx_bf16",
    }
    record = logging.makeLogRecord({"msg": "started", **description})
    assert json.loads(SafeJsonFormatter().format(record)).items() >= description.items()


def test_unreadable_cpu_details_never_block_startup(tmp_path: Path) -> None:
    assert describe_host_cpu(tmp_path / "missing") == {}
    (tmp_path / "empty").write_text("", encoding="utf-8")
    assert describe_host_cpu(tmp_path / "empty") == {}


def test_reports_the_limits_in_effect(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("ATEN_CPU_CAPABILITY", "avx2")

    assert describe_host_cpu(tmp_path / "missing") == {
        "cpu_limits": "ATEN_CPU_CAPABILITY=avx2"
    }


def test_a_limit_already_set_by_an_operator_wins() -> None:
    environ = {"MKL_ENABLE_INSTRUCTIONS": "SSE4_2"}

    limit_cpu_instructions(environ)

    assert environ == {**AVX2_LIMITS, "MKL_ENABLE_INSTRUCTIONS": "SSE4_2"}


@pytest.mark.parametrize(
    ("profile", "limits"),
    [("azure", AVX2_LIMITS), ("huggingface", {}), ("local", {})],
)
def test_launcher_limits_only_azure_and_before_pytorch_loads(
    profile: str, limits: dict[str, str]
) -> None:
    # A separate process, because the libraries read these once per process.
    probe = f"""
import json, os, sys, uvicorn
def run(*_, **__):
    import openweight_platform.api.app
    limits = {{k: os.environ[k] for k in {list(AVX2_LIMITS)!r} if k in os.environ}}
    print(json.dumps([limits, "torch" in sys.modules]))
uvicorn.run = run
from openweight_platform.api.run import main
main()
"""
    completed = subprocess.run(
        [sys.executable, "-c", probe],
        env={**os.environ, "OPENWEIGHT_DEPLOYMENT_PROFILE": profile},
        capture_output=True,
        text=True,
        check=True,
    )

    assert json.loads(completed.stdout.splitlines()[-1]) == [limits, False]
