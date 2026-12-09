#!/usr/bin/env python3
"""Profile workspace-scoped native Copilot SDK sessions using the shared normalizer."""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from datetime import UTC, datetime
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
PLUGIN_ROOT = SCRIPT_DIR.parents[2]
ROOT = SCRIPT_DIR.parents[4] if len(SCRIPT_DIR.parents) > 4 else PLUGIN_ROOT


def _resolve_profiler_path() -> Path | None:
    for candidate in (
        PLUGIN_ROOT / "server/python/profile_debug_log.py",
        ROOT / "tools/scripts/profile_debug_log.py",
    ):
        if candidate.is_file():
            return candidate
    return None


class _StdlibProfiler:
    """Minimal self-contained fallback when profile_debug_log.py is not bundled."""

    @staticmethod
    def discover_sdk_logs(repository: Path, log_dir: Path) -> list[Path]:
        repo_norm = str(repository.resolve()).lower().replace("\\", "/").rstrip("/")
        if not log_dir.is_dir():
            return []
        matched: list[Path] = []
        for events in log_dir.glob("*/events.jsonl"):
            try:
                with events.open("r", encoding="utf-8", errors="replace") as fh:
                    first = fh.readline()
                start = json.loads(first) if first.strip() else {}
                ctx = (start.get("data") or {}).get("context") or {}
                for field in ("gitRoot", "cwd"):
                    val = ctx.get(field)
                    if isinstance(val, str) and val.lower().replace("\\", "/").rstrip("/") == repo_norm:
                        matched.append(events.resolve())
                        break
            except (OSError, json.JSONDecodeError):
                continue
        return sorted(matched, key=lambda p: p.stat().st_mtime)

    @staticmethod
    def load_spans(file: Path) -> list[dict]:
        spans: list[dict] = []
        with file.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    spans.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
        return spans

    @staticmethod
    def profile(spans: list[dict]) -> dict:
        tool_calls = sum(1 for s in spans if s.get("type") == "tool.execution_start")
        user_turns = sum(1 for s in spans if s.get("type") == "user.message")
        assistant_turns = sum(1 for s in spans if s.get("type") == "assistant.message")
        errors = [
            {"type": s.get("type"), "id": s.get("id")}
            for s in spans
            if s.get("type") == "tool.execution_complete" and not (s.get("data") or {}).get("success", True)
        ]
        return {
            "event_count": len(spans),
            "user_turns": user_turns,
            "assistant_turns": assistant_turns,
            "tool_calls": tool_calls,
            "error_count": len(errors),
            "errors": errors,
            "duplicate_reads": [],
        }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--log-dir", type=Path, default=Path.home() / ".copilot/session-state")
    parser.add_argument("--repository", type=Path, default=Path.cwd())
    parser.add_argument("--log", type=Path, action="append")
    parser.add_argument("--latest", type=int, default=0)
    parser.add_argument("--summary-only", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args(argv)
    if args.latest < 0:
        parser.error("--latest cannot be negative")
    profiler_path = _resolve_profiler_path()
    if profiler_path is not None:
        spec = importlib.util.spec_from_file_location("profile_debug_log", profiler_path)
        assert spec and spec.loader
        profiler = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(profiler)
    else:
        profiler = _StdlibProfiler
    try:
        candidates = profiler.discover_sdk_logs(args.repository, args.log_dir)
        logs = [file.resolve() for file in args.log] if args.log else candidates
        if not logs or any(file not in candidates for file in logs):
            raise ValueError("select existing native sessions belonging to this repository")
        if args.latest:
            logs = logs[-args.latest :]
        sessions = []
        for file in logs:
            metrics = profiler.profile(profiler.load_spans(file))
            if args.summary_only:
                metrics.pop("errors", None)
                metrics.pop("duplicate_reads", None)
            sessions.append({"log_path": str(file), "metrics": metrics})
        output = (
            json.dumps(
                {
                    "generated": datetime.now(UTC).isoformat(),
                    "repository": str(args.repository.resolve()),
                    "sessions_analyzed": len(sessions),
                    "sessions": sessions,
                },
                indent=2,
            )
            + "\n"
        )
        if args.output:
            destination = args.output.resolve()
            if destination.name == "events.jsonl" and destination.is_relative_to(args.log_dir.expanduser().resolve()):
                raise ValueError("analysis output must not overwrite native event logs")
            args.output.write_text(output, encoding="utf-8")
        else:
            print(output, end="")
    except (OSError, ValueError) as exc:
        print(f"Native log analysis failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
