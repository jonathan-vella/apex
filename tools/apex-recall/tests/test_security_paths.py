"""Path-boundary regressions for recall workspaces and indexed artifacts."""

from __future__ import annotations

import json
import os
import sqlite3
import sys
from pathlib import Path

import pytest

from apex_recall import config
from apex_recall import indexer
from apex_recall import project_paths
from apex_recall.commands import finding


def _symlink(link: Path, target: Path, *, directory: bool = False) -> None:
    try:
        link.symlink_to(target, target_is_directory=directory)
    except OSError as error:
        pytest.skip(f"Symlinks require additional privileges on this platform: {error}")


def _workspace(monkeypatch: pytest.MonkeyPatch, root: Path) -> Path:
    monkeypatch.setenv("APEX_ROOT", str(root))
    (root / "agent-output" / "demo").mkdir(parents=True)
    return root / "agent-output" / "demo"


@pytest.mark.parametrize(
    "project",
    [
        "",
        ".",
        "..",
        "../escape",
        "nested/project",
        r"nested\project",
        "/absolute",
        r"C:\absolute",
        " drive ",
        "project.",
        "éclair",
        "a" * 101,
        "_starts-with-underscore",
    ],
)
def test_project_identifiers_are_one_safe_component(monkeypatch, tmp_path, project):
    monkeypatch.setenv("APEX_ROOT", str(tmp_path))
    with pytest.raises(ValueError, match="Project identifier"):
        project_paths.project_dir(project)


@pytest.mark.parametrize("project", ["a", "A1", "demo.project", "a" * 100, "under_score"])
def test_project_identifiers_match_node_contract(monkeypatch, tmp_path, project):
    monkeypatch.setenv("APEX_ROOT", str(tmp_path))
    assert project_paths.project_dir(project).name == project


@pytest.mark.parametrize(
    "artifact",
    [
        "../outside.json",
        "subdir/../../outside.json",
        r"subdir\..\outside.json",
        r"contracts\artifact.json",
        "/absolute/artifact.json",
        r"C:\absolute\artifact.json",
        "agent-output/other/artifact.json",
    ],
)
def test_project_file_rejects_escaping_artifacts(monkeypatch, tmp_path, artifact):
    project = _workspace(monkeypatch, tmp_path)
    with pytest.raises(ValueError):
        project_paths.resolve_project_file(project, artifact)
    with pytest.raises(ValueError):
        project_paths.resolve_project_file(Path(project), Path(artifact))


@pytest.mark.parametrize("resolver", [project_paths.resolve_contract_path, project_paths.resolve_review_path])
@pytest.mark.parametrize("filename", ["../outside.json", r"nested\file.json", "/outside.json"])
def test_canonical_artifact_resolvers_reject_non_filenames(monkeypatch, tmp_path, resolver, filename):
    project = _workspace(monkeypatch, tmp_path)
    with pytest.raises(ValueError):
        resolver(project, filename)


def test_path_object_project_api_rejects_escaping_scope(monkeypatch, tmp_path):
    _workspace(monkeypatch, tmp_path)
    outside = tmp_path / "outside" / "demo"
    outside.mkdir(parents=True)
    with pytest.raises(ValueError):
        project_paths.resolve_review_path(outside, "review.json")


def test_explicit_apex_root_is_authoritative_for_nested_workspace(monkeypatch, tmp_path):
    parent = tmp_path / "parent"
    (parent / "agent-output").mkdir(parents=True)
    nested = parent / "nested"
    deeper = nested / "work"
    deeper.mkdir(parents=True)
    monkeypatch.setenv("APEX_ROOT", str(nested))
    monkeypatch.chdir(deeper)

    assert config.find_workspace_root() == nested.resolve()
    assert config.get_agent_output_dir() == nested.resolve() / "agent-output"
    assert project_paths.workspace_root_for() == nested.resolve()


def test_default_recall_cache_is_outside_workspace(monkeypatch, tmp_path):
    monkeypatch.setenv("APEX_ROOT", str(tmp_path))
    monkeypatch.delenv("APEX_PLUGIN_DATA", raising=False)
    monkeypatch.delenv("PLUGIN_DATA", raising=False)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path.parent / f"{tmp_path.name}-external-cache"))
    cache_path = config.get_db_path()
    assert not cache_path.is_relative_to(tmp_path)


def test_linked_agent_output_is_rejected_before_indexing(monkeypatch, tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.md").write_text("OUTSIDE SECRET", encoding="utf-8")
    _symlink(root / "agent-output", outside, directory=True)
    monkeypatch.setenv("APEX_ROOT", str(root))

    with pytest.raises(ValueError, match="Linked agent-output"):
        indexer.reindex(db_path=root / "index.db")
    assert not (root / "index.db").exists() or not _indexed_content(root / "index.db")


def test_linked_project_root_is_rejected(monkeypatch, tmp_path):
    root = tmp_path / "workspace"
    agent_output = root / "agent-output"
    agent_output.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    _symlink(agent_output / "demo", outside, directory=True)
    monkeypatch.setenv("APEX_ROOT", str(root))

    with pytest.raises(ValueError, match="Linked project roots"):
        project_paths.project_dir("demo")
    with pytest.raises(ValueError, match="Linked project roots"):
        indexer.reindex(db_path=root / "index.db")


@pytest.mark.parametrize("link_kind", ["directory", "file", "dangling"])
def test_indexer_rejects_nested_links_and_clears_cached_bytes(monkeypatch, tmp_path, link_kind):
    project = _workspace(monkeypatch, tmp_path / "workspace")
    root = project.parents[1]
    db = root / "tmp" / "index.db"
    normal = project / "artifact.md"
    normal.write_text("INITIAL BYTES", encoding="utf-8")
    assert indexer.reindex(db_path=db) == 1

    outside = root.parent / "outside"
    outside.mkdir()
    secret = outside / "secret.json"
    secret.write_text(json.dumps({"secret": "OUTSIDE SECRET"}), encoding="utf-8")
    normal.unlink()
    if link_kind == "directory":
        _symlink(project / "contracts", outside, directory=True)
    elif link_kind == "file":
        _symlink(project / "linked.json", secret)
    else:
        _symlink(project / "dangling.json", outside / "missing.json")

    with pytest.raises(ValueError, match="Linked"):
        indexer.reindex(db_path=db)
    assert not _indexed_content(db)


@pytest.mark.parametrize("kind", ["agent-output", "project", "directory", "file"])
def test_windows_junction_fallback_is_rejected_at_every_index_level(monkeypatch, tmp_path, kind):
    project = _workspace(monkeypatch, tmp_path / "workspace")
    root = project.parents[1]
    db = root / "index.db"
    (project / "artifact.md").write_text("inside", encoding="utf-8")
    target = {
        "agent-output": project.parent,
        "project": project,
        "directory": project / "contracts",
        "file": project / "artifact.md",
    }[kind]
    if kind == "directory":
        target.mkdir()

    original = config.is_link_or_junction
    linked = lambda path: original(path) or Path(path) == target
    monkeypatch.setattr(config, "is_link_or_junction", linked)
    monkeypatch.setattr(indexer, "is_link_or_junction", linked)

    with pytest.raises(ValueError, match="Linked"):
        indexer.reindex(db_path=db)
    assert not _indexed_content(db)


def test_explicit_workspace_scope_is_used_during_walk(monkeypatch, tmp_path):
    explicit = tmp_path / "explicit"
    ambient = tmp_path / "ambient"
    explicit_project = _workspace(monkeypatch, explicit)
    (explicit_project / "artifact.md").write_text("EXPLICIT", encoding="utf-8")
    (ambient / "agent-output").mkdir(parents=True)
    (ambient / "agent-output" / "ambient.md").write_text("AMBIENT", encoding="utf-8")
    monkeypatch.setenv("APEX_ROOT", str(ambient))
    db = explicit / "index.db"

    assert indexer.reindex(workspace_root=explicit, db_path=db) == 1
    assert _indexed_content(db) == ["EXPLICIT"]


def test_scope_resolution_failure_clears_populated_index(monkeypatch, tmp_path):
    project = _workspace(monkeypatch, tmp_path / "workspace")
    root = project.parents[1]
    db = root / "index.db"
    (project / "artifact.md").write_text("STALE", encoding="utf-8")
    assert indexer.reindex(db_path=db) == 1
    assert _indexed_content(db) == ["STALE"]
    wrong_output = tmp_path / "other" / "agent-output"

    with pytest.raises(ValueError, match="outside the workspace"):
        indexer.reindex(workspace_root=root, db_path=db, agent_output_dir=wrong_output)
    assert not _indexed_content(db)


def test_ambient_scope_failure_clears_default_populated_index(monkeypatch, tmp_path):
    project = _workspace(monkeypatch, tmp_path / "workspace")
    root = project.parents[1]
    db = config.get_db_path(root)
    artifact = project / "artifact.md"
    artifact.write_text("STALE", encoding="utf-8")
    assert indexer.reindex() == 1
    assert _indexed_content(db) == ["STALE"]
    output = project.parent
    original = config.is_link_or_junction
    linked = lambda path: original(path) or Path(path) == output
    monkeypatch.setattr(config, "is_link_or_junction", linked)
    monkeypatch.setattr(indexer, "is_link_or_junction", linked)

    with pytest.raises(ValueError, match="Linked agent-output"):
        indexer.reindex()
    assert not _indexed_content(db)


def test_read_failure_clears_populated_index(monkeypatch, tmp_path):
    project = _workspace(monkeypatch, tmp_path / "workspace")
    root = project.parents[1]
    db = root / "index.db"
    (project / "artifact.md").write_text("STALE", encoding="utf-8")
    assert indexer.reindex(db_path=db) == 1
    monkeypatch.setattr(indexer, "_read_text_safe", lambda path: (_ for _ in ()).throw(OSError("denied")))

    with pytest.raises(OSError, match="denied"):
        indexer.reindex(db_path=db)
    assert not _indexed_content(db)


def test_governance_preview_rejects_linked_destination(tmp_path):
    scripts = (
        Path(__file__).resolve().parents[3]
        / "plugins/apex/skills/apex-azure-governance-discovery/scripts"
    )
    sys.path.insert(0, str(scripts))
    try:
        from render_governance import emit_preview_md
    finally:
        sys.path.pop(0)
    project = tmp_path / "workspace" / "agent-output" / "demo"
    (project / "contracts").mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    _symlink(project / "_meta", outside, directory=True)
    output = project / "contracts" / "04-governance-constraints.json"

    with pytest.raises(ValueError, match="links"):
        emit_preview_md({"project": "demo"}, output)


@pytest.mark.parametrize("operation", ["reindex", "ensure_fresh"])
def test_scan_error_clears_populated_index(monkeypatch, tmp_path, operation):
    project = _workspace(monkeypatch, tmp_path / "workspace")
    root = project.parents[1]
    db = root / "index.db"
    (project / "artifact.md").write_text("STALE", encoding="utf-8")
    assert indexer.reindex(db_path=db) == 1

    def failed_walk(*args, **kwargs):
        onerror = kwargs["onerror"]

        def walk():
            onerror(PermissionError("scan denied"))
            yield

        return walk()

    monkeypatch.setattr(indexer.os, "walk", failed_walk)
    with pytest.raises(PermissionError, match="scan denied"):
        getattr(indexer, operation)(db_path=db)
    assert not _indexed_content(db)


@pytest.mark.parametrize("linked_component", ["tmp", "db"])
def test_index_database_rejects_symlinked_cache_ancestor_or_file(monkeypatch, tmp_path, linked_component):
    project = _workspace(monkeypatch, tmp_path / "workspace")
    root = project.parents[1]
    target = root.parent / f"external-{linked_component}"
    if linked_component == "tmp":
        target.mkdir()
        link = root / "tmp"
    else:
        target.write_text("DO NOT OPEN", encoding="utf-8")
        (root / "tmp").mkdir()
        link = root / "tmp" / "index.db"
    _symlink(link, target, directory=linked_component == "tmp")

    with pytest.raises(ValueError, match="links or junctions|outside"):
        indexer.reindex(db_path=link if linked_component == "db" else link / "index.db")
    if linked_component == "db":
        assert target.read_text(encoding="utf-8") == "DO NOT OPEN"


def test_mismatched_explicit_and_ambient_roots_only_clear_explicit_cache(monkeypatch, tmp_path):
    explicit = tmp_path / "explicit"
    ambient = tmp_path / "ambient"
    explicit_project = _workspace(monkeypatch, explicit)
    ambient_project = _workspace(monkeypatch, ambient)
    (explicit_project / "artifact.md").write_text("EXPLICIT STALE", encoding="utf-8")
    (ambient_project / "artifact.md").write_text("AMBIENT CACHED", encoding="utf-8")
    explicit_db = explicit / "index.db"
    ambient_db = ambient / "index.db"
    assert indexer.reindex(workspace_root=explicit, db_path=explicit_db) == 1
    assert indexer.reindex(workspace_root=ambient, db_path=ambient_db) == 1
    monkeypatch.setenv("APEX_ROOT", str(ambient))

    with pytest.raises(ValueError, match="outside the workspace"):
        indexer.reindex(
            workspace_root=explicit,
            db_path=explicit_db,
            agent_output_dir=ambient / "agent-output",
        )

    assert not _indexed_content(explicit_db)
    assert _indexed_content(ambient_db) == ["AMBIENT CACHED"]


def test_add_many_rejects_files_outside_workspace(monkeypatch, tmp_path):
    workspace = tmp_path / "workspace"
    _workspace(monkeypatch, workspace)
    outside = tmp_path / "outside.json"
    outside.write_text('["secret"]', encoding="utf-8")
    inside = workspace / "agent-output" / "demo" / "findings.json"
    inside.write_text('["ok"]', encoding="utf-8")

    assert finding._read_bulk_payload(str(inside)) == ["ok"]
    with pytest.raises(OSError, match="inside the workspace"):
        finding._read_bulk_payload(str(outside))


def test_deletion_only_marks_index_stale_and_rebuilds(monkeypatch, tmp_path):
    project = _workspace(monkeypatch, tmp_path / "workspace")
    root = project.parents[1]
    db = root / "index.db"
    removed = project / "removed.md"
    kept = project / "kept.md"
    removed.write_text("REMOVE", encoding="utf-8")
    kept.write_text("KEEP", encoding="utf-8")
    assert indexer.reindex(db_path=db) == 2
    removed.unlink()

    conn = indexer.ensure_fresh(db_path=db)
    try:
        assert conn.execute("SELECT COUNT(*) FROM artifacts").fetchone()[0] == 1
        assert conn.execute("SELECT content FROM artifacts").fetchone()[0] == "KEEP"
    finally:
        conn.close()


def _indexed_content(db: Path) -> list[str]:
    if not db.exists():
        return []
    with sqlite3.connect(db) as connection:
        return [row[0] for row in connection.execute("SELECT content FROM artifacts")]
