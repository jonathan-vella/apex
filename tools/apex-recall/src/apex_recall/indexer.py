"""Indexer: walks agent-output/, parses artifacts, writes to SQLite + FTS5."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import stat
from pathlib import Path

from .config import DEFAULT_AGENT_OUTPUT_DIR, get_agent_output_dir, get_db_path, get_recall_cache_root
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


def _selected_cache_roots(workspace_root: Path) -> list[Path]:
    roots = [Path(workspace_root).absolute(), get_recall_cache_root()]
    cache = (os.environ.get("APEX_PLUGIN_DATA") or os.environ.get("PLUGIN_DATA") or "").strip()
    if cache:
        roots.append(Path(cache).absolute())
    return roots


def _validate_db_path(db_path: Path, workspace_root: Path) -> Path:
    supplied = Path(db_path).absolute()
    resolved = supplied.resolve(strict=False)
    allowed = None
    for candidate in _selected_cache_roots(workspace_root):
        base = candidate.resolve(strict=False)
        if supplied.is_relative_to(candidate) and resolved.is_relative_to(base):
            allowed = (candidate, base)
            break
    if allowed is None:
        raise ValueError(f"Recall database path is outside the selected workspace/cache root: {db_path}")

    lexical_root, canonical_root = allowed
    current = supplied
    while current != lexical_root:
        if is_link_or_junction(current):
            raise ValueError(f"Recall database path cannot contain links or junctions: {current}")
        current = current.parent
    if is_link_or_junction(lexical_root):
        raise ValueError(f"Recall cache root cannot be a link or junction: {lexical_root}")
    try:
        resolved.relative_to(canonical_root)
    except ValueError:
        raise ValueError(f"Recall database path escapes its workspace/cache root: {db_path}") from None
    return supplied


def init_db(db_path: Path, workspace_root: Path | None = None) -> sqlite3.Connection:
    """Create or open the SQLite database and ensure schema exists."""
    if workspace_root is None:
        workspace_root = workspace_root_for()
    db_path = _validate_db_path(db_path, workspace_root)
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

        def scan_error(error: OSError) -> None:
            raise error

        for root, dirs, files in os.walk(canonical_project, followlinks=False, onerror=scan_error):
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


def _clear_index(db_path: Path, workspace_root: Path) -> None:
    conn = init_db(db_path, workspace_root)
    try:
        conn.execute("DELETE FROM artifacts")
        conn.execute("DELETE FROM meta")
        conn.commit()
    finally:
        conn.close()


def _cleanup_scope(
    workspace_root: Path | None, db_path: Path | None, agent_output_dir: Path | None
) -> tuple[Path | None, Path | None]:
    if workspace_root is not None:
        root = Path(workspace_root).resolve()
    elif os.environ.get("APEX_ROOT", "").strip():
        root = Path(os.environ["APEX_ROOT"]).resolve()
    elif agent_output_dir is not None:
        output = Path(agent_output_dir)
        root = output.parent.resolve() if output.name == DEFAULT_AGENT_OUTPUT_DIR else None
    else:
        cwd = Path.cwd()
        root = None
        for candidate in (cwd, *cwd.parents):
            output = candidate / DEFAULT_AGENT_OUTPUT_DIR
            try:
                exists = output.exists() or output.is_symlink()
            except OSError:
                exists = True
            if exists:
                root = candidate.resolve()
                break
        if root is None:
            root = cwd.resolve()
    if db_path is not None:
        return root, Path(db_path)
    if root is not None:
        return root, get_db_path(root)
    return None, None


def reindex(
    workspace_root: Path | None = None,
    db_path: Path | None = None,
    agent_output_dir: Path | None = None,
) -> int:
    """Full reindex of agent-output/ into the SQLite database.

    Returns the number of artifacts indexed.
    """
    cleanup_root, failure_db = _cleanup_scope(workspace_root, db_path, agent_output_dir)
    try:
        root, agent_output_dir = _index_scope(workspace_root, agent_output_dir)
    except (OSError, ValueError):
        if cleanup_root is not None and failure_db is not None:
            _clear_index(failure_db, cleanup_root)
        raise
    if failure_db is None:
        failure_db = get_db_path(root)
    if db_path is None:
        db_path = failure_db
    try:
        files = _walk_agent_output(agent_output_dir, root)
    except (OSError, ValueError):
        _clear_index(failure_db, root)
        raise

    rows = []
    try:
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
            rel_path = str(canonical.relative_to(root))
            rows.append((project, step, rel_path, artifact_type, mtime, content))
    except (OSError, RuntimeError, ValueError):
        _clear_index(failure_db, root)
        raise

    conn = init_db(db_path, root)
    try:
        # Clear existing data
        conn.execute("DELETE FROM artifacts")

        for row in rows:
            conn.execute(
                """INSERT OR REPLACE INTO artifacts
                   (project, step, file_path, artifact_type, modified_time, content)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                row,
            )

        # Record index time
        import time

        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
            ("last_indexed", str(time.time())),
        )
        conn.commit()
        return len(rows)
    except (OSError, RuntimeError, ValueError):
        conn.rollback()
        conn.close()
        _clear_index(db_path, root)
        raise
    finally:
        conn.close()


def ensure_fresh(
    workspace_root: Path | None = None,
    db_path: Path | None = None,
    agent_output_dir: Path | None = None,
) -> sqlite3.Connection:
    """Return a connection to a fresh-enough index, reindexing if stale."""
    cleanup_root, failure_db = _cleanup_scope(workspace_root, db_path, agent_output_dir)
    try:
        root, agent_output_dir = _index_scope(workspace_root, agent_output_dir)
    except (OSError, ValueError):
        if cleanup_root is not None and failure_db is not None:
            _clear_index(failure_db, cleanup_root)
        raise
    if failure_db is None:
        failure_db = get_db_path(root)
    if db_path is None:
        db_path = failure_db

    needs_reindex = False

    if not db_path.exists():
        needs_reindex = True
    else:
        conn = init_db(db_path, root)
        row = conn.execute("SELECT value FROM meta WHERE key='last_indexed'").fetchone()
        if row is None:
            needs_reindex = True
            conn.close()
        else:
            try:
                last_indexed = float(row[0])
            except (TypeError, ValueError):
                conn.close()
                _clear_index(db_path, root)
                raise ValueError("Recall index has invalid freshness metadata")
            try:
                files = _walk_agent_output(agent_output_dir, root)
                current_paths = {str(path.relative_to(root)) for _project, path in files}
                indexed_paths = {row[0] for row in conn.execute("SELECT file_path FROM artifacts")}
                needs_reindex = current_paths != indexed_paths or any(
                    fpath.stat().st_mtime > last_indexed for _project, fpath in files
                )
                if not needs_reindex:
                    return conn
                conn.close()
            except (OSError, ValueError):
                conn.close()
                _clear_index(db_path, root)
                raise

    if needs_reindex:
        reindex(root, db_path, agent_output_dir)

    return init_db(db_path, root)
