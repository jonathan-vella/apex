"""Configuration constants for apex-recall."""

from __future__ import annotations

# Workspace root: resolved relative to repo structure (tools/apex-recall/src/apex_recall/config.py)
# At runtime, prefer APEX_ROOT env var or cwd-based detection.
import hashlib
import os
import stat
from pathlib import Path

DEFAULT_AGENT_OUTPUT_DIR = "agent-output"
DEFAULT_DB_PATH = "tmp/.apex-recall.db"


def is_link_or_junction(path: Path) -> bool:
    """Return whether a filesystem entry is a symbolic link or Windows junction."""
    path = Path(path)
    if path.is_symlink():
        return True
    is_junction = getattr(path, "is_junction", None)
    if is_junction is not None:
        try:
            if is_junction():
                return True
        except OSError:
            return True
    if os.name == "nt":
        try:
            attributes = path.lstat().st_file_attributes
            return bool(attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
        except (AttributeError, OSError):
            return False
    return False


def find_workspace_root() -> Path:
    """Walk up from cwd looking for agent-output/ directory."""
    configured = os.environ.get("APEX_ROOT", "").strip()
    if configured:
        root = Path(configured).resolve()
        return root

    cwd = Path.cwd()
    for candidate in [cwd, *cwd.parents]:
        agent_output = candidate / DEFAULT_AGENT_OUTPUT_DIR
        if is_link_or_junction(agent_output):
            raise ValueError(f"Linked agent-output directory is not allowed: {agent_output}")
        if agent_output.is_dir():
            return candidate
    # Fall back to cwd
    return cwd


def find_plugin_assets_root(workspace_root: Path | None = None) -> Path:
    """Resolve immutable APEX plugin assets (scripts, schemas, workflow-graph, baseline).

    Prefers APEX_PLUGIN_ROOT when running from an installed Agent Plugin so brownfield
    workspaces need zero APEX repository files; falls back to workspace_root for in-repo runs.
    """
    plugin_root = os.environ.get("APEX_PLUGIN_ROOT", "").strip()
    if plugin_root:
        return Path(plugin_root).resolve()
    return (workspace_root or find_workspace_root()).resolve()


def get_agent_output_dir(workspace_root: Path | None = None) -> Path:
    root = Path(workspace_root or find_workspace_root()).resolve()
    agent_output = root / DEFAULT_AGENT_OUTPUT_DIR
    if is_link_or_junction(agent_output):
        raise ValueError(f"Linked agent-output directory is not allowed: {agent_output}")
    if agent_output.exists() and not agent_output.is_dir():
        raise ValueError(f"Agent-output path is not a directory: {agent_output}")
    return agent_output


def get_recall_cache_root() -> Path:
    plugin_data = (os.environ.get("APEX_PLUGIN_DATA") or os.environ.get("PLUGIN_DATA") or "").strip()
    if plugin_data:
        return Path(plugin_data).resolve() / "recall"
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local").resolve()
    else:
        base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache").resolve()
    return base / "apex" / "recall"


def get_db_path(workspace_root: Path | None = None) -> Path:
    root = (workspace_root or find_workspace_root()).resolve()
    worktree_hash = hashlib.sha256(str(root).encode("utf-8")).hexdigest()[:16]
    return get_recall_cache_root() / f"{worktree_hash}.db"
