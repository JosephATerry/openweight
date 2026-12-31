#!/usr/bin/env python3
"""Start the local voice demo at http://localhost:8000/assistant.

The database login is read from the named local container's own settings, kept
in memory, and never printed. The server starts with a minimal environment, so
cloud tokens in your shell are not passed on.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DATABASE_NAMES = ("POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD")
# Kept apart from frontend/dist, which deployment builds use without voice.
FRONTENDS = {
    "local": ROOT / ".cache/voice-frontend",
    "browser": ROOT / ".cache/voice-frontend-browser",
}
INHERITED = ("PATH", "HOME", "LANG", "LD_LIBRARY_PATH")


def container_database(name: str) -> dict[str, str]:
    result = subprocess.run(
        ["docker", "inspect", "--type", "container", name],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        raise SystemExit(f"Container {name!r} was not found.")
    details = json.loads(result.stdout)[0]
    if not details["State"]["Running"]:
        raise SystemExit(f"Start the database first: docker start {name}")
    bindings = (details["NetworkSettings"]["Ports"] or {}).get("5432/tcp") or []
    if not bindings:
        raise SystemExit(f"Container {name!r} does not publish PostgreSQL.")
    declared = dict(item.split("=", 1) for item in details["Config"]["Env"])
    missing = [key for key in DATABASE_NAMES if not declared.get(key)]
    if missing:
        raise SystemExit(f"Container {name!r} lacks: {', '.join(missing)}")
    return {
        **{key: declared[key] for key in DATABASE_NAMES},
        "POSTGRES_HOST": "127.0.0.1",
        "POSTGRES_PORT": bindings[0]["HostPort"],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--postgres-container", default="openweight-policy-manual-postgres"
    )
    parser.add_argument("--port", default="8000")
    parser.add_argument("--api-only", action="store_true")
    parser.add_argument(
        "--voice-mode",
        choices=sorted(FRONTENDS),
        default="local",
        help="'browser' previews hosted voice, which uses no local speech model",
    )
    arguments = parser.parse_args()

    frontend = FRONTENDS[arguments.voice_mode]
    if not arguments.api_only and not (frontend / "index.html").is_file():
        raise SystemExit("Build the voice frontend first; see docs/voice.md.")

    environment = {key: os.environ[key] for key in INHERITED if key in os.environ}
    environment.update(container_database(arguments.postgres_container))
    environment.update(
        PYTHONPATH=str(ROOT / "src"),
        # GPT-OSS loading verifies its GPU kernel's publisher online, so offline
        # mode breaks it. So does HF_HUB_DISABLE_TELEMETRY, which makes
        # kernels 0.14.1 send an invalid header. No saved token is sent.
        HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
        OPENWEIGHT_DEPLOYMENT_PROFILE="local",
        OPENWEIGHT_API_HOST="127.0.0.1",
        OPENWEIGHT_API_PORT=arguments.port,
        OPENWEIGHT_VOICE_ENABLED="true" if arguments.voice_mode == "local" else "false",
        OPENWEIGHT_FRONTEND_DIST_DIR=str(frontend),
        OPENWEIGHT_FRONTEND_ENABLED="false" if arguments.api_only else "true",
    )
    os.chdir(ROOT)
    os.execve(
        sys.executable,
        [sys.executable, "-m", "openweight_platform.api.run"],
        environment,
    )


if __name__ == "__main__":
    main()
