"""Canonical dual-path resolution for agent-output/{project}/ (layout_version 2 + legacy root fallback)."""

from __future__ import annotations

import os
import re
from pathlib import Path, PureWindowsPath

from . import config

LAYOUT_SUBDIRS = ("assets", "contracts", "reviews", "_meta")
_PROJECT_IDENTIFIER = re.compile(r"(?:[A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9_.-]{0,98}[A-Za-z0-9_-])\Z")


def workspace_root_for(workspace_root: Path | None = None) -> Path:
    """Return the resolved workspace root directory."""
    return Path(workspace_root or config.find_workspace_root()).resolve()


def validate_project_identifier(project: str) -> str:
    """Validate with the same 1-100 character ASCII contract as Node."""
    if not isinstance(project, str) or _PROJECT_IDENTIFIER.fullmatch(project) is None:
        raise ValueError(
            "Project identifier must be 1-100 ASCII letters, digits, underscores, "
            "dots, or hyphens, start with a letter or digit, and not end in a dot"
        )
    return project


def _validate_relative_path(relative: str | os.PathLike[str]) -> str:
    if not isinstance(relative, (str, os.PathLike)):
        raise ValueError("Project artifact path must be a relative path")
    raw = os.fspath(relative)
    if not isinstance(raw, str):
        raise ValueError("Project artifact path must be text")
    parts = raw.split("/")
    if (
        not raw
        or "\\" in raw
        or "\x00" in raw
        or any(ord(character) < 32 for character in raw)
        or any(part in ("", ".", "..") for part in parts)
        or any(":" in part for part in parts)
        or Path(raw).is_absolute()
        or PureWindowsPath(raw).is_absolute()
        or PureWindowsPath(raw).drive
    ):
        raise ValueError("Project artifact path must remain inside the project as a safe relative path")
    return raw


def _reject_links(base: Path, target: Path) -> None:
    current = target
    while True:
        if config.is_link_or_junction(current):
            raise ValueError(f"Project paths cannot contain links: {current}")
        if current == base:
            return
        if base not in current.parents:
            raise ValueError(f"Project path exceeds its canonical scope: {target}")
        current = current.parent


def contained_relative_path(base: Path, relative: str | os.PathLike[str]) -> Path:
    """Return a canonical path below a caller-selected trusted base."""
    directory = Path(base)
    if config.is_link_or_junction(directory):
        raise ValueError(f"Path base cannot be a link: {directory}")
    raw = _validate_relative_path(relative)
    candidate = directory / Path(raw)
    _reject_links(directory, candidate)
    try:
        candidate.resolve(strict=False).relative_to(directory.resolve(strict=False))
    except (OSError, RuntimeError, ValueError):
        raise ValueError(f"Project artifact path exceeds its canonical scope: {raw}") from None
    return candidate


def contained_project_path(base: Path, relative: str | os.PathLike[str], workspace_root: Path | None = None) -> Path:
    """Return a canonical project-local path after rejecting traversal and links."""
    directory = _coerce_project_dir(base, workspace_root)
    return contained_relative_path(directory, relative)


def _workspace_for_project_path(path: Path, workspace_root: Path | None) -> Path:
    if workspace_root is not None:
        return workspace_root_for(workspace_root)
    if os.environ.get("APEX_ROOT", "").strip():
        return workspace_root_for()
    if path.parent.name != config.DEFAULT_AGENT_OUTPUT_DIR:
        raise ValueError(f"Path is not a project directory under agent-output: {path}")
    return path.parent.parent.resolve()


def _coerce_project_dir(project_or_dir: str | Path, workspace_root: Path | None = None) -> Path:
    if isinstance(project_or_dir, str):
        return project_dir(project_or_dir, workspace_root)
    if not isinstance(project_or_dir, Path):
        raise ValueError("Project must be an identifier or project directory Path")
    root = _workspace_for_project_path(project_or_dir, workspace_root)
    identifier = validate_project_identifier(project_or_dir.name)
    expected = project_dir(identifier, root)
    try:
        Path(project_or_dir).resolve(strict=False).relative_to(expected.resolve(strict=False))
    except (OSError, RuntimeError, ValueError):
        raise ValueError(f"Project path is outside the workspace project scope: {project_or_dir}") from None
    if Path(project_or_dir).resolve(strict=False) != expected.resolve(strict=False):
        raise ValueError(f"Project path must name the canonical project root: {project_or_dir}")
    return expected


def project_dir(project: str, workspace_root: Path | None = None) -> Path:
    """Return the path to ``agent-output/{project}/``."""
    identifier = validate_project_identifier(project)
    root = workspace_root_for(workspace_root)
    agent_output = config.get_agent_output_dir(root)
    directory = agent_output / identifier
    if config.is_link_or_junction(directory):
        raise ValueError(f"Linked project roots are not allowed: {directory}")
    if directory.exists() and not directory.is_dir():
        raise ValueError(f"Project root is not a directory: {directory}")
    try:
        directory.resolve(strict=False).relative_to(agent_output.resolve(strict=False))
    except (OSError, RuntimeError, ValueError):
        raise ValueError(f"Project root exceeds the agent-output scope: {project}") from None
    return directory


def is_layout_v2(
    project_or_dir: str | Path,
    data: dict | None = None,
    workspace_root: Path | None = None,
) -> bool:
    """Return True when the project uses the structured subfolder layout (v2)."""
    pdir = _coerce_project_dir(project_or_dir, workspace_root)
    if isinstance(data, dict) and data.get("layout_version") == 2:
        return True
    session = contained_project_path(pdir, "_meta/00-session-state.json", workspace_root)
    if session.exists():
        return True
    contracts = contained_project_path(pdir, "contracts", workspace_root)
    reviews = contained_project_path(pdir, "reviews", workspace_root)
    return bool(contracts.is_dir() or reviews.is_dir())


def ensure_layout_v2_dirs(pdir: Path) -> None:
    """Create the canonical v2 subfolder hierarchy under ``agent-output/{project}/``."""
    pdir = _coerce_project_dir(pdir)
    for sub in LAYOUT_SUBDIRS:
        target = contained_project_path(pdir, sub)
        target.mkdir(parents=True, exist_ok=True)
    for meta_sub in ("inputs", "pricing", "previews", "scratch"):
        target = contained_project_path(pdir, f"_meta/{meta_sub}")
        target.mkdir(parents=True, exist_ok=True)


def resolve_session_state_path(project: str, workspace_root: Path | None = None) -> Path:
    """Return the path to a project's ``00-session-state.json`` (checking ``_meta/`` first, then root)."""
    pdir = project_dir(project, workspace_root)
    v2 = contained_project_path(pdir, "_meta/00-session-state.json", workspace_root)
    v1 = contained_project_path(pdir, "00-session-state.json", workspace_root)
    if v2.exists():
        return v2
    if v1.exists():
        return v1
    if is_layout_v2(pdir):
        return v2
    return v1


def _resolve_in_subdir(
    project_or_dir: str | Path,
    subdir: str,
    filename: str,
    workspace_root: Path | None = None,
) -> Path:
    pdir = _coerce_project_dir(project_or_dir, workspace_root)
    name = _validate_relative_path(filename)
    if "/" in name:
        raise ValueError("Canonical artifact resolver requires a filename, not a nested path")
    v2 = contained_project_path(pdir, f"{subdir}/{name}", workspace_root)
    v1 = contained_project_path(pdir, name, workspace_root)
    if v2.exists():
        return v2
    if v1.exists():
        return v1
    return v2 if is_layout_v2(pdir) else v1


def resolve_contract_path(
    project_or_dir: str | Path,
    filename: str,
    workspace_root: Path | None = None,
) -> Path:
    """Resolve a canonical contract JSON in ``contracts/`` with root fallback."""
    if filename in ("04-governance-constraints.json", "04-policy-feasibility.json"):
        from .state_writer import read_state

        pdir = _coerce_project_dir(project_or_dir, workspace_root)
        state_root = workspace_root or pdir.parent.parent
        state_path = resolve_session_state_path(pdir.name, state_root)
        if state_path.is_file():
            state = read_state(state_path)
            scope = state.get("decisions", {}).get("material_inputs", {}).get("azure_read_scope", {}).get("value", {})
            if isinstance(scope, dict) and "scope_ref" in scope:
                from .policy_source import private_evidence_path, private_scope

                _, directory = private_scope(pdir.name, state)
                target = directory / filename
                return private_evidence_path(directory, target) if target.exists() else target
    return _resolve_in_subdir(project_or_dir, "contracts", filename, workspace_root)


def resolve_review_path(
    project_or_dir: str | Path,
    filename: str,
    workspace_root: Path | None = None,
) -> Path:
    """Resolve a challenger findings or decision JSON in ``reviews/`` with root fallback."""
    return _resolve_in_subdir(project_or_dir, "reviews", filename, workspace_root)


def resolve_asset_path(
    project_or_dir: str | Path,
    filename: str,
    workspace_root: Path | None = None,
) -> Path:
    """Resolve a diagram/chart asset in ``assets/`` with root fallback."""
    return _resolve_in_subdir(project_or_dir, "assets", filename, workspace_root)


def resolve_meta_path(
    project_or_dir: str | Path,
    filename: str,
    workspace_root: Path | None = None,
) -> Path:
    """Resolve a metadata/assessment/scratch file in ``_meta/`` with root fallback."""
    return _resolve_in_subdir(project_or_dir, "_meta", filename, workspace_root)


def resolve_project_file(
    project_or_dir: str | Path,
    rel_or_name: str,
    workspace_root: Path | None = None,
) -> Path:
    """Resolve any project-local path across root and v2 subfolders."""
    pdir = _coerce_project_dir(project_or_dir, workspace_root)
    rel = _validate_relative_path(rel_or_name)
    parts = rel.split("/")
    if len(parts) >= 3 and parts[0] == "agent-output":
        if parts[1] != pdir.name:
            raise ValueError("Artifact path names a different project")
        rel = "/".join(parts[2:])
    if not rel:
        raise ValueError("Project artifact path must name a file")
    direct = contained_project_path(pdir, rel, workspace_root)
    if direct.exists():
        return direct
    candidates = (
        f"_meta/inputs/{rel}",
        f"_meta/{rel}",
        f"_meta/scratch/{rel}",
        f"_meta/pricing/{rel}",
        f"_meta/previews/{rel}",
    )
    for relative in candidates:
        prefix = contained_project_path(pdir, relative, workspace_root)
        if prefix.exists():
            return prefix
    name = rel.rsplit("/", 1)[-1]
    for sub in (
        "contracts",
        "reviews",
        "_meta",
        "assets",
        "_meta/pricing",
        "_meta/previews",
        "_meta/scratch",
        "_meta/inputs",
    ):
        candidate = contained_project_path(pdir, f"{sub}/{name}", workspace_root)
        if candidate.exists():
            return candidate
    root_candidate = contained_project_path(pdir, name, workspace_root)
    if root_candidate.exists():
        return root_candidate
    return direct
