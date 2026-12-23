"""Indexer: walks agent-output/, parses artifacts, writes to SQLite + FTS5."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import stat
from pathlib import Path

from .config import DEFAULT_AGENT_OUTPUT_DIR, get_agent_output_dir, get_db_path
from .config import is_link_or_junction
from .project_paths import contained_project_path, project_dir, validate_project_identifier, workspace_root_for

# ── Schema ──────────────────────────────────────────────────────────────────

CREATE_ARTIFACTS_TABLE = """
CREATE TABLE IF NOT EXISTS artifacts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    project     TEXT NOT NULL,
    step        TEXT NOT NULL DEFAULT '',
    file_path   TEXT NOT NULL UNIQUE,
    artifact_type TEXT NOT NULL DEFAULT '',
    modified_time REAL NOT NULL,
    content     TEXT NOT NULL DEFAULT ''
);
"""

CREATE_FTS_TABLE = """
CREATE VIRTUAL TABLE IF NOT EXISTS artifacts_fts USING fts5(
    project,
    step,
    file_path,
    artifact_type,
    content,
    content=artifacts,
    content_rowid=id
);
"""

CREATE_FTS_TRIGGERS = """
CREATE TRIGGER IF NOT EXISTS artifacts_ai AFTER INSERT ON artifacts BEGIN
    INSERT INTO artifacts_fts(rowid, project, step, file_path, artifact_type, content)
    VALUES (new.id, new.project, new.step, new.file_path, new.artifact_type, new.content);
END;

CREATE TRIGGER IF NOT EXISTS artifacts_ad AFTER DELETE ON artifacts BEGIN
    INSERT INTO artifacts_fts(artifacts_fts, rowid, project, step, file_path, artifact_type, content)
    VALUES ('delete', old.id, old.project, old.step, old.file_path, old.artifact_type, old.content);
END;

CREATE TRIGGER IF NOT EXISTS artifacts_au AFTER UPDATE ON artifacts BEGIN
    INSERT INTO artifacts_fts(artifacts_fts, rowid, project, step, file_path, artifact_type, content)
    VALUES ('delete', old.id, old.project, old.step, old.file_path, old.artifact_type, old.content);
    INSERT INTO artifacts_fts(rowid, project, step, file_path, artifact_type, content)
    VALUES (new.id, new.project, new.step, new.file_path, new.artifact_type, new.content);
END;
"""

CREATE_META_TABLE = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);
"""

# ── Artifact type classification ────────────────────────────────────────────

# Map filename patterns to artifact types
_ARTIFACT_PATTERNS: list[tuple[str, str]] = [
    (r"00-session-state\.json$", "session-state"),
    (r"00-handoff\.md$", "handoff"),
    (r"01-assessment-brief\.md$", "assessment-brief"),
    (r"03-cost-management-report\.md$", "cost-management"),
    (r"(assessment-evidence|03-cost-management)\.json$", "assessment-evidence"),
    (r"03-des-diagram\.(py|png|svg|mmd)$", "diagram"),
    (r"01-requirements\.md$", "requirements"),
    (r"02-architecture.*\.md$", "architecture"),
    (r"03-des-.*\.md$", "design"),
    (r"04-governance-constraints\.json$", "governance-json"),
    (r"04-governance-constraints\.md$", "governance"),
    (r"04-implementation-plan\.md$", "implementation-plan"),
    (r"04-dependency-diagram", "diagram"),
    (r"04-runtime-diagram", "diagram"),
    (r"06-deployment-summary\.md$", "deployment-summary"),
    (r"07-.*\.md$", "as-built"),
    (r"09-lessons-learned\.json$", "lessons-json"),
    (r"09-lessons-learned\.md$", "lessons"),
]


def classify_artifact(filename: str) -> str:
    """Classify an artifact file by its name pattern."""
    for pattern, artifact_type in _ARTIFACT_PATTERNS:
        if re.search(pattern, filename):
            return artifact_type
    if filename.endswith(".json"):
        return "json"
    if filename.endswith(".md"):
        return "markdown"
    return "other"


def extract_step(filename: str) -> str:
    """Extract step number from artifact filename (e.g. '01' from '01-requirements.md')."""
    match = re.match(r"^(\d{2})-", filename)
    return match.group(1) if match else ""


# ── Parsing helpers ─────────────────────────────────────────────────────────


def _read_text_safe(path: Path, max_bytes: int = 512_000) -> str:
    """Read a regular non-linked file as text, truncating large files."""
    try:
        mode = path.lstat().st_mode
        if is_link_or_junction(path) or not stat.S_ISREG(mode):
            raise OSError(f"Index input is not a regular file: {path}")
        size = path.stat().st_size
        if size > max_bytes:
            with open(path, encoding="utf-8", errors="replace") as f:
                return f.read(max_bytes)
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError as error:
        raise ValueError(f"Index input could not be read safely: {path}") from error


def _parse_json_safe(text: str) -> dict | list | None:
    """Parse JSON text, returning None on failure."""
    try:
        return json.loads(text)
    except json.JSONDecodeError, ValueError:
        return None


# ── Core indexer ────────────────────────────────────────────────────────────


def init_db(db_path: Path) -> sqlite3.Connection:
    """Create or open the SQLite database and ensure schema exists."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.executescript(CREATE_ARTIFACTS_TABLE)
    conn.executescript(CREATE_FTS_TABLE)
    conn.executescript(CREATE_FTS_TRIGGERS)
    conn.executescript(CREATE_META_TABLE)
    return conn


_SKIP_WALK_DIRS = frozenset({"pricing-evidence", "archive", "__pycache__", "node_modules"})


def _index_scope(
    workspace_root: Path | None = None, agent_output_dir: Path | None = None
) -> tuple[Path, Path]:
    if workspace_root is not None:
        root = workspace_root_for(workspace_root)
    elif agent_output_dir is not None and not os.environ.get("APEX_ROOT", "").strip():
        candidate = Path(agent_output_dir)
        if candidate.name != DEFAULT_AGENT_OUTPUT_DIR:
            raise ValueError(f"Index root must be named {DEFAULT_AGENT_OUTPUT_DIR}: {candidate}")
        root = candidate.parent.resolve()
    else:
        root = workspace_root_for()
    expected = get_agent_output_dir(root)
    if agent_output_dir is None:
        return root, expected
    supplied = Path(agent_output_dir).resolve(strict=False)
    if supplied != expected.resolve(strict=False):
        raise ValueError(f"Agent-output directory is outside the workspace: {agent_output_dir}")
    if is_link_or_junction(Path(agent_output_dir)):
        raise ValueError(f"Linked agent-output directory is not allowed: {agent_output_dir}")
    return root, expected


def _walk_agent_output(agent_output_dir: Path, workspace_root: Path | None = None) -> list[tuple[str, Path]]:
    """Walk a canonical agent-output tree, rejecting every link encountered."""
    results = []
    _, agent_output_dir = _index_scope(workspace_root, agent_output_dir)
    if is_link_or_junction(agent_output_dir):
        raise ValueError(f"Linked agent-output directory is not allowed: {agent_output_dir}")
    if not agent_output_dir.exists():
        return results
    if not agent_output_dir.is_dir():
        raise ValueError(f"Agent-output path is not a directory: {agent_output_dir}")

    for project_path in sorted(agent_output_dir.iterdir()):
        if is_link_or_junction(project_path):
            raise ValueError(f"Linked project roots are not allowed: {project_path}")
        if not project_path.is_dir() or project_path.name.startswith("."):
            continue
        project = validate_project_identifier(project_path.name)
        canonical_project = project_dir(project, agent_output_dir.parent)
        for root, dirs, files in os.walk(canonical_project, followlinks=False):
            root_path = Path(root)
            if is_link_or_junction(root_path):
                raise ValueError(f"Linked project directories are not allowed: {root_path}")
            try:
                root_path.resolve(strict=False).relative_to(canonical_project.resolve(strict=False))
            except (OSError, RuntimeError, ValueError):
                raise ValueError(f"Indexer walked outside its project scope: {root_path}") from None
            for directory in dirs:
                child = root_path / directory
                if is_link_or_junction(child):
                    raise ValueError(f"Linked project directories are not allowed: {child}")
            dirs[:] = [
                d
                for d in dirs
                if not d.startswith(".") and d not in _SKIP_WALK_DIRS and not d.endswith(".retail-evidence")
            ]
            for fname in sorted(files):
                fpath = root_path / fname
                if is_link_or_junction(fpath):
                    raise ValueError(f"Linked artifact files are not allowed: {fpath}")
                if fname.startswith("."):
                    continue
                if fpath.suffix in (".md", ".json"):
                    relative = fpath.relative_to(canonical_project).as_posix()
                    contained_project_path(canonical_project, relative, agent_output_dir.parent)
                    if not stat.S_ISREG(fpath.lstat().st_mode):
                        raise ValueError(f"Indexed artifacts must be regular files: {fpath}")
                    results.append((project, fpath))
    return results


def _clear_index(db_path: Path) -> None:
    conn = init_db(db_path)
    try:
        conn.execute("DELETE FROM artifacts")
        conn.execute("DELETE FROM meta")
        conn.commit()
    finally:
        conn.close()


def _known_db_path(
    workspace_root: Path | None, db_path: Path | None, agent_output_dir: Path | None
) -> Path | None:
    if db_path is not None:
        return Path(db_path)
    if workspace_root is not None:
        return get_db_path(Path(workspace_root).resolve())
    if agent_output_dir is not None:
        supplied_output = Path(agent_output_dir)
        if supplied_output.name == DEFAULT_AGENT_OUTPUT_DIR:
            return get_db_path(supplied_output.parent.resolve())
    configured = os.environ.get("APEX_ROOT", "").strip()
    if configured:
        return get_db_path(Path(configured).resolve())
    cwd = Path.cwd()
    for candidate in (cwd, *cwd.parents):
        output = candidate / DEFAULT_AGENT_OUTPUT_DIR
        if output.exists() or is_link_or_junction(output):
            return get_db_path(candidate.resolve())
    return None


def reindex(
    workspace_root: Path | None = None,
    db_path: Path | None = None,
    agent_output_dir: Path | None = None,
) -> int:
    """Full reindex of agent-output/ into the SQLite database.

    Returns the number of artifacts indexed.
    """
    failure_db = _known_db_path(workspace_root, db_path, agent_output_dir)
    try:
        root, agent_output_dir = _index_scope(workspace_root, agent_output_dir)
    except (OSError, ValueError):
        if failure_db is not None:
            _clear_index(failure_db)
        raise
    if failure_db is None:
        failure_db = get_db_path(root)
    if db_path is None:
        db_path = failure_db
    try:
        files = _walk_agent_output(agent_output_dir, root)
    except (OSError, ValueError):
        _clear_index(failure_db)
        raise

    conn = init_db(db_path)
    try:
        # Clear existing data
        conn.execute("DELETE FROM artifacts")

        count = 0
        for project, fpath in files:
            filename = fpath.name
            artifact_type = classify_artifact(filename)
            step = extract_step(filename)
            relative = fpath.relative_to(agent_output_dir / project).as_posix()
            canonical = contained_project_path(agent_output_dir / project, relative, root)
            content = _read_text_safe(canonical)
            if not content and canonical.stat().st_size:
                raise ValueError(f"Index input could not be read safely: {canonical}")
            mtime = canonical.stat().st_mtime

            # Use repo-relative path
            rel_path = str(canonical.relative_to(root))

            conn.execute(
                """INSERT OR REPLACE INTO artifacts
                   (project, step, file_path, artifact_type, modified_time, content)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (project, step, rel_path, artifact_type, mtime, content),
            )
            count += 1

        # Record index time
        import time

        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
            ("last_indexed", str(time.time())),
        )
        conn.commit()
        return count
    except (OSError, RuntimeError, ValueError):
        conn.rollback()
        _clear_index(db_path)
        raise
    finally:
        conn.close()


def ensure_fresh(
    workspace_root: Path | None = None,
    db_path: Path | None = None,
    agent_output_dir: Path | None = None,
) -> sqlite3.Connection:
    """Return a connection to a fresh-enough index, reindexing if stale."""
    failure_db = _known_db_path(workspace_root, db_path, agent_output_dir)
    try:
        root, agent_output_dir = _index_scope(workspace_root, agent_output_dir)
    except (OSError, ValueError):
        if failure_db is not None:
            _clear_index(failure_db)
        raise
    if failure_db is None:
        failure_db = get_db_path(root)
    if db_path is None:
        db_path = failure_db

    needs_reindex = False

    if not db_path.exists():
        needs_reindex = True
    else:
        conn = init_db(db_path)
        row = conn.execute("SELECT value FROM meta WHERE key='last_indexed'").fetchone()
        if row is None:
            needs_reindex = True
            conn.close()
        else:
            try:
                last_indexed = float(row[0])
            except (TypeError, ValueError):
                conn.close()
                _clear_index(db_path)
                raise ValueError("Recall index has invalid freshness metadata")
            # Check if any file in agent-output/ is newer than the index
            try:
                for _project, fpath in _walk_agent_output(agent_output_dir, root):
                    if fpath.stat().st_mtime > last_indexed:
                        needs_reindex = True
                        conn.close()
                        break
                else:
                    return conn
            except (OSError, ValueError):
                conn.close()
                _clear_index(db_path)
                raise

    if needs_reindex:
        reindex(root, db_path, agent_output_dir)

    return init_db(db_path)
