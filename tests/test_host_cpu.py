from __future__ import annotations

import json
import logging
from pathlib import Path

from openweight_platform.api.host_cpu import describe_host_cpu
from openweight_platform.api.logging import SafeJsonFormatter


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
