"""Canonical digest of a review's frozen input paths, so start and finish records agree."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

from .config import is_link_or_junction

_IGNORED = {".git", ".terraform", "node_modules", ".venv", "__pycache__"}


def _win_long_path(target: Path) -> Path:
    """Apply Windows extended-length prefix when needed so paths >= 260 chars work."""
    if os.name != "nt":
        return target
    raw = str(target)
    if raw.startswith("\\\\?\\") or len(raw) < 240:
        return target
    if raw.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + raw.lstrip("\\"))
    return Path("\\\\?\\" + raw)


def _strip_win_long_prefix(target: Path) -> Path:
    if os.name != "nt":
        return target
    raw = str(target)
    if raw.startswith("\\\\?\\UNC\\"):
        return Path("\\\\" + raw[8:])
    if raw.startswith("\\\\?\\"):
        return Path(raw[4:])
    return target


def _walk(target: Path):
    fs_target = _win_long_path(target)
    if is_link_or_junction(fs_target):
        raise ValueError(f"Review inputs cannot contain links: {target}")
    if fs_target.is_dir():
        for child in sorted(fs_target.iterdir(), key=lambda item: item.name):
            if child.name not in _IGNORED:
                yield from _walk(target / child.name)
    elif fs_target.is_file():
        yield target
    else:
        raise ValueError(f"Review input not found: {target}")


def inputs_digest(root: Path, paths: list[str]) -> str:
    """SHA-256 over sorted ``[workspace-relative POSIX path, file SHA-256]`` pairs, compact JSON."""
    root = _strip_win_long_prefix(root.resolve())
    entries: dict[str, str] = {}
    for raw in paths:
        if raw.startswith("apex-private-policy:"):
            from .policy_source import resolve_private_reference

            target = resolve_private_reference(raw, root)
            entries[raw] = hashlib.sha256(_win_long_path(target).read_bytes()).hexdigest()
            continue
        target = _strip_win_long_prefix((root / raw).resolve())
        try:
            target.relative_to(root)
        except ValueError:
            raise ValueError(f"Review input is outside the workspace: {raw}") from None
        for file in _walk(root / raw):
            relative = _strip_win_long_prefix(file.resolve()).relative_to(root).as_posix()
            entries[relative] = hashlib.sha256(_win_long_path(file).read_bytes()).hexdigest()
    if not entries:
        raise ValueError("Review inputs contain no files")
    payload = json.dumps(sorted(entries.items()), separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()
