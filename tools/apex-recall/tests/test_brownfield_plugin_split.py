"""Phase 0 brownfield tests: workspaceRoot vs APEX_PLUGIN_ROOT + PLUGIN_DATA split."""

from __future__ import annotations

import gzip
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from apex_recall.config import find_plugin_assets_root, get_db_path

REPO_ROOT = Path(__file__).resolve().parents[3]
LEGACY_WORKFLOW_GRAPH = (
    REPO_ROOT / "apex-legacy" / ".github" / "skills" / "apex-workflow-engine" / "templates" / "workflow-graph.json"
)


def _run_recall(
    args: list[str],
    *,
    workspace: Path,
    plugin_root: Path,
    plugin_data: Path,
    xdg_state: Path,
) -> subprocess.CompletedProcess[str]:
    env = {
        **os.environ,
        "APEX_ROOT": str(workspace),
        "APEX_PLUGIN_ROOT": str(plugin_root),
        "PLUGIN_DATA": str(plugin_data),
        "XDG_STATE_HOME": str(xdg_state),
    }
    return subprocess.run(
        [sys.executable, "-m", "apex_recall", *args],
        cwd=workspace,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.fixture
def brownfield_env(tmp_path: Path) -> dict[str, Path]:
    workspace = tmp_path / "brownfield-app"
    workspace.mkdir()
    plugin_root = tmp_path / "plugin-root"
    graph_dest = plugin_root / ".github" / "skills" / "apex-workflow-engine" / "templates" / "workflow-graph.json"
    graph_dest.parent.mkdir(parents=True)
    shutil.copyfile(LEGACY_WORKFLOW_GRAPH, graph_dest)

    cost_script_dest = plugin_root / "tools" / "scripts" / "assessment-cost.mjs"
    cost_script_dest.parent.mkdir(parents=True)
    shutil.copyfile(REPO_ROOT / "apex-legacy" / "tools" / "scripts" / "assessment-cost.mjs", cost_script_dest)

    baseline_dest = plugin_root / ".github" / "data" / "alz-corp-policy-baseline.json.gz"
    baseline_dest.parent.mkdir(parents=True)
    baseline_payload = {
        "baseline_kind": "alz-corp-default",
        "coverage_status": "COMPLETE",
        "subscriptions": {
            "00000000-0000-0000-0000-00000000a1c0": {
                "source": "alz-corp-default",
                "provenance": {"verified_against_tenant": False},
                "discovery_status": "COMPLETE",
                "discovery_options": {"include_defender_auto": True},
            }
        },
    }
    baseline_dest.write_bytes(gzip.compress(json.dumps(baseline_payload).encode("utf-8")))

    plugin_data = tmp_path / "plugin-data"
    plugin_data.mkdir()
    xdg_state = tmp_path / "xdg-state"
    xdg_state.mkdir()
    return {
        "workspace": workspace,
        "plugin_root": plugin_root,
        "plugin_data": plugin_data,
        "xdg_state": xdg_state,
    }


def test_config_resolves_plugin_root_and_plugin_data_cache(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    plugin_root = tmp_path / "plugin-root"
    plugin_root.mkdir()
    plugin_data = tmp_path / "plugin-data"
    plugin_data.mkdir()

    monkeypatch.setenv("APEX_PLUGIN_ROOT", str(plugin_root))
    monkeypatch.setenv("PLUGIN_DATA", str(plugin_data))

    assert find_plugin_assets_root(workspace) == plugin_root.resolve()
    db_path = get_db_path(workspace)
    assert db_path.parent == plugin_data.resolve() / "recall"
    assert db_path.suffix == ".db"
    assert not db_path.is_relative_to(plugin_root.resolve())
    assert not db_path.is_relative_to(workspace.resolve())


def test_brownfield_gated_transitions_and_three_store_isolation(brownfield_env: dict[str, Path]) -> None:
    workspace = brownfield_env["workspace"]
    plugin_root = brownfield_env["plugin_root"]
    plugin_data = brownfield_env["plugin_data"]
    xdg_state = brownfield_env["xdg_state"]

    # Confirm brownfield workspace has zero APEX repo files.
    assert not (workspace / "tools").exists()
    assert not (workspace / ".github").exists()

    # 1. Init session state in brownfield workspace.
    init_res = _run_recall(["init", "demo", "--json"], **brownfield_env)
    assert init_res.returncode == 0, init_res.stderr
    assert json.loads(init_res.stdout)["created"] is True
    state_file = workspace / "agent-output" / "demo" / "_meta" / "00-session-state.json"
    assert state_file.is_file()

    # Derived FTS5 cache lives in PLUGIN_DATA/recall/, never in workspace/tmp or plugin_root.
    reindex_res = _run_recall(["reindex", "--json"], **brownfield_env)
    assert reindex_res.returncode == 0, reindex_res.stderr
    recall_dbs = list((plugin_data / "recall").glob("*.db"))
    assert len(recall_dbs) == 1
    assert not (workspace / "tmp").exists()

    # 2. policy-source --assumed-corp resolves shared Corp baseline from APEX_PLUGIN_ROOT.
    corp_res = _run_recall(
        [
            "policy-source",
            "demo",
            "--assumed-corp",
            "--owner",
            "architect",
            "--request-id",
            "req-corp-1",
            "--environment",
            "dev",
            "--json",
        ],
        **brownfield_env,
    )
    assert corp_res.returncode == 0, f"stdout={corp_res.stdout} stderr={corp_res.stderr}"
    assert json.loads(corp_res.stdout)["policy_source"] == "assumed-corp"

    # 3. policy-source tenant scope persists in XDG_STATE_HOME outside workspace and PLUGIN_DATA.
    tenant_res = _run_recall(
        [
            "policy-source",
            "demo",
            "--tenant",
            "11111111-2222-3333-4444-555555555555",
            "--subscription",
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "--authorize-policy-read",
            "--owner",
            "architect",
            "--request-id",
            "req-tenant-1",
            "--environment",
            "dev",
            "--json",
        ],
        **brownfield_env,
    )
    assert tenant_res.returncode == 0, f"stdout={tenant_res.stdout} stderr={tenant_res.stderr}"

    show_scope_res = _run_recall(
        ["policy-source", "demo", "--show-private-scope", "--json"],
        **brownfield_env,
    )
    assert show_scope_res.returncode == 0, f"stdout={show_scope_res.stdout} stderr={show_scope_res.stderr}"
    scope_file = Path(json.loads(show_scope_res.stdout)["scope_file"]).resolve()
    assert scope_file.is_file()
    assert scope_file.is_relative_to(xdg_state.resolve())
    assert not scope_file.is_relative_to(workspace.resolve())
    assert not scope_file.is_relative_to(plugin_data.resolve())

    # 4. Gated Step 1 -> Step 2 transition with audited challenger skip + handoff (delivery project).
    del_dir = workspace / "agent-output" / "delivery-demo"
    (del_dir / "_meta").mkdir(parents=True)
    del_state = del_dir / "_meta" / "00-session-state.json"
    del_state.write_text(
        json.dumps(
            {
                "schema_version": "session-state-v3",
                "project": "delivery-demo",
                "current_step": 1,
                "steps": {
                    "1": {"name": "Requirements", "status": "in_progress", "started": "2026-11-30T00:00:00Z"},
                    "2": {"name": "Architecture", "status": "pending"},
                },
                "decisions": {},
                "decision_log": [],
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    # Write gating artifact so complete-step exercises the challenger gate.
    (del_dir / "01-requirements.md").write_text("# Requirements\n", encoding="utf-8")

    # Without challenger sidecar or audited skip, complete-step must refuse (exit 2).
    blocked_res = _run_recall(["complete-step", "delivery-demo", "1", "--json"], **brownfield_env)
    assert blocked_res.returncode == 2
    assert json.loads(blocked_res.stdout)["error"] == "challenger_findings_missing"

    # With audited skip, transition 1 -> 2 succeeds cleanly.
    trans_res = _run_recall(
        [
            "transition",
            "delivery-demo",
            "--from-step",
            "1",
            "--to-step",
            "2",
            "--complete",
            "--allow-missing-challenger",
            "--challenger-skip-reason",
            "brownfield spike test",
            "--json",
        ],
        **brownfield_env,
    )
    assert trans_res.returncode == 0, f"stdout={trans_res.stdout} stderr={trans_res.stderr}"
    assert json.loads(trans_res.stdout)["to_step"] == "2"

    # 5. Handoff emits clean JSON from brownfield workspace.
    handoff_res = _run_recall(["handoff", "delivery-demo", "--json"], **brownfield_env)
    assert handoff_res.returncode == 0, handoff_res.stderr
    handoff_payload = json.loads(handoff_res.stdout)
    assert handoff_payload["project"] == "delivery-demo"

    # 6. recover-state restores a corrupt primary state file from backup.
    del_state.write_text("{corrupt json", encoding="utf-8")
    rec_res = _run_recall(
        ["recover-state", "delivery-demo", "--reason", "brownfield corruption recovery test", "--json"],
        **brownfield_env,
    )
    assert rec_res.returncode == 0, f"stdout={rec_res.stdout} stderr={rec_res.stderr}"
    rec_payload = json.loads(rec_res.stdout)
    assert rec_payload["revision"]
    assert json.loads(del_state.read_text(encoding="utf-8"))["project"] == "delivery-demo"

    # 7. Standalone assessment start resolves workflow-graph.json from APEX_PLUGIN_ROOT.
    init_assess = _run_recall(["init", "assess-demo", "--json"], **brownfield_env)
    assert init_assess.returncode == 0, init_assess.stderr
    scope_req = {
        "scenario": "evidence_only",
        "source": "iac",
        "receipt": {"owner": "architect", "request_id": "req-assess-1", "approved": True},
        "scope": {
            "categories": ["configuration", "topology"],
            "iac_paths": ["infra/main.bicep"],
            "azure_scopes": [],
        },
        "reporting": {
            "as_of": "2026-11-30T00:00:00Z",
            "periods": [{"id": "previous_month", "from": "2026-10-01", "to": "2026-10-31"}],
            "currency": None,
        },
    }
    assess_res = _run_recall(
        ["assessment", "assess-demo", "--action", "start", "--request", json.dumps(scope_req), "--json"],
        **brownfield_env,
    )
    assert assess_res.returncode == 0, f"stdout={assess_res.stdout} stderr={assess_res.stderr}"
    assert json.loads(assess_res.stdout)["phase"] == "evidence"
