"""Behavioral checkpoints for practical scope, views and bounded review cycles."""

import copy
import importlib
import json
import shutil
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from .test_reliability import setup
from .test_transition import _seed_review


def practical_project(tmp_path: Path):
    project, writer, cli = setup(tmp_path)
    module = importlib.import_module("apex_recall.practical")
    data = writer.read_state(project / "00-session-state.json")
    data["decisions"]["workflow_contract"] = module.CONTRACT
    record = {
        "input_id": "diagnostic_acceptance",
        "value": "DEV only; PROD residency unresolved",
        "environments": ["dev"],
        "owner": "platform-owner",
        "request_id": "human-scope",
    }
    module.record_input(data, record)
    module.grant_phase(
        data,
        "3_5",
        {
            "request_id": "human-phase",
            "input_ids": [record["input_id"]],
            "environments": ["dev"],
        },
    )
    writer.write_state("synthetic", data)
    return project, writer, cli, module, record


def test_authority_views_and_proceed_reject_partial_publication_and_material_drift(tmp_path: Path):
    project, writer, cli, module, record = practical_project(tmp_path)
    governance = project / "04-governance-constraints.json"
    governance.write_text(
        json.dumps({"findings": [{"effect": "deny"}], "discovery_metadata": {"signature": "original"}})
    )
    markdown = project / "04-governance-constraints.md"
    markdown.write_text("# Governance\n\n## Reconciliation\n")
    data = writer.read_state(project / "00-session-state.json")
    assert module.check_views
    with pytest.raises(ValueError, match="missing or stale"):
        module.check_views("synthetic", data, "3_5")
    module.sync_views("synthetic", data, "3_5")
    writer.write_state("synthetic", data)
    projected = json.loads(governance.read_text())
    assert projected["findings"] == [{"effect": "deny"}]
    assert projected["discovery_metadata"] == {"signature": "original"}
    assert projected["project_assessment"]["inputs"][record["input_id"]]["value"] == record["value"]
    data = writer.read_state(project / "00-session-state.json")
    module.check_views("synthetic", data, "3_5")
    assert "PROD residency unresolved" in markdown.read_text()
    markdown.write_text(markdown.read_text().replace("DEV only", "DEV and PROD"))
    with pytest.raises(ValueError, match="inconsistent"):
        module.check_views("synthetic", data, "3_5")
    module.sync_views("synthetic", data, "3_5")
    writer.write_state("synthetic", data)
    data = writer.read_state(project / "00-session-state.json")
    changed = {**record, "value": "Different decision", "request_id": "new-owner-response"}
    module.record_input(data, changed)
    with pytest.raises(ValueError, match="stale"):
        module.check_views("synthetic", data, "3_5")
    assert data["decision_log"][-1]["supersedes"]


@pytest.mark.parametrize(
    "field,value",
    [
        ("value", "PROD acceptance too"),
        ("environments", ["dev", "prod"]),
        ("owner", "different-owner"),
        ("request_id", "unobserved-request"),
    ],
)
def test_material_changes_cannot_be_disguised_as_mechanical_repairs(tmp_path: Path, field: str, value: object):
    _, _, _, module, record = practical_project(tmp_path)
    before = {"scope": record}
    after = copy.deepcopy(before)
    after["scope"][field] = value
    for repair in module.MECHANICAL_REPAIRS:
        with pytest.raises(ValueError, match="Material"):
            module.assert_routine(before, after, repair)
    module.assert_routine(before, before, "render")
    with pytest.raises(ValueError):
        module.assert_routine(before, before, "arbitrary-wording-change")


def test_core_synthetic_loop_removes_administrative_fields_not_material_decisions(tmp_path: Path):
    project, writer, _, module, _ = practical_project(tmp_path)
    # Same scenario: capture scope once, correct a derived record, retain final stage approval.
    before = [
        ["diagnostic_acceptance"],
        ["approve_json_sync"],
        ["approve_markdown_sync"],
        ["authorize_closure"],
        ["stage_approval"],
    ]
    data = writer.read_state(project / "00-session-state.json")
    module.sync_views("synthetic", data, "3_5")
    writer.write_state("synthetic", data)
    module.check_views("synthetic", writer.read_state(project / "00-session-state.json"), "3_5")
    proposed = [
        {"kind": "material", "input_id": "diagnostic_acceptance"},
        {
            "kind": "routine",
            "input_id": "approve_json_sync",
            "repair": "render",
            "protected_after": module.projection(data, "3_5"),
        },
        {
            "kind": "routine",
            "input_id": "approve_markdown_sync",
            "repair": "render",
            "protected_after": module.projection(data, "3_5"),
        },
        {"kind": "stage_approval", "input_id": "stage_approval"},
    ]
    generated = module.pending_questions(data, "3_5", proposed)
    # The scope decision already happened in both runs; include that same initial interaction.
    after = [["diagnostic_acceptance"], *[[item["input_id"]] for item in generated]]
    assert len(after) < len(before)
    assert sum(map(len, after)) < sum(map(len, before))
    assert set(sum(before, [])) - set(sum(after, [])) == {
        "approve_json_sync",
        "approve_markdown_sync",
        "authorize_closure",
    }
    assert after[0] == before[0] and after[-1] == before[-1]


def test_cycle_counts_failure_and_requires_explicit_extension_not_new_worker(tmp_path: Path, monkeypatch):
    project, writer, cli, module, _ = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    module.sync_views("synthetic", data, "3_5")
    writer.write_state("synthetic", data)
    artifact = project / "artifact.md"
    artifact.write_text("Original")
    request = {
        "request_id": "initial",
        "step": "3_5",
        "project_name": "synthetic",
        "artifact_path": "agent-output/synthetic/artifact.md",
        "review_focus": "governance-reconciliation",
        "pass_number": 1,
        "output_path": "agent-output/synthetic/findings.json",
        "prior_findings": None,
        "supporting_inputs": [
            {
                "path": "agent-output/synthetic/assessment-step-3_5.json",
                "sha256": writer.file_revision(project / "assessment-step-3_5.json"),
            }
        ],
    }
    path = tmp_path / "request.json"
    path.write_text(json.dumps(request))
    # Request/provenance validation has real fixtures in test_record_review.mjs; this test isolates accounting.
    monkeypatch.setattr(
        module.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
    )

    def audit(identity: str, outcome: str, *extra: str) -> int:
        request["request_id"] = identity
        path.write_text(json.dumps(request))
        return cli.main(
            [
                "review-audit",
                "synthetic",
                "3_5",
                "--attempt-kind",
                "invocation",
                "--review-request",
                str(path),
                "--attempt-outcome",
                outcome,
                *extra,
                "--json",
            ]
        )

    assert audit("initial", "started") == 0
    assert audit("initial", "failed") == 0
    request["prior_findings"] = []
    artifact.write_text("Routine correction")
    assert audit("closure", "started", "--closure-of", "initial") == 0
    assert audit("closure", "completed", "--closure-of", "initial", "--review-output", "nonempty") == 0
    closure_result = project / "closure-findings.json"
    closure_result.write_text(
        json.dumps(
            {
                "challenged_artifact": "agent-output/synthetic/artifact.md",
                "review_focus": "governance-reconciliation",
                "pass_number": 1,
                "overall_assessment": "APPROVED",
                "review_execution": {"request_id": "closure"},
            }
        )
    )
    request["output_path"] = "agent-output/synthetic/closure-findings.json"
    assert (
        audit(
            "closure",
            "completed",
            "--closure-of",
            "initial",
            "--review-output",
            "nonempty",
            "--review-result",
            str(closure_result),
        )
        == 0
    )
    assert audit("new-worker", "started", "--closure-of", "initial") == 1
    state = writer.read_state(project / "00-session-state.json")
    key = module.cycle_identity(request)
    assert state["decisions"]["review_cycles"][key]["calls"] == 2
    assert state["decisions"]["review_cycles"][key]["current_path"] == "closure-findings.json"
    module.extend_cycle(
        state,
        {
            "cycle_id": key,
            "max_calls": 3,
            "request_id": "explicit-owner-extension",
            "projection_sha256": module.digest(module.projection(state, "3_5")),
        },
    )
    writer.write_state("synthetic", state)
    assert audit("authorized-extra", "started", "--closure-of", "initial") == 0
    assert len(writer.read_state(project / "00-session-state.json")["review_attempts"]) == 5


def test_adoption_is_dry_run_until_owner_write_and_preserves_history(tmp_path: Path, capsys):
    project, writer, cli = setup(tmp_path)
    path = project / "00-session-state.json"
    before = path.read_bytes()
    assert cli.main(["decide", "synthetic", "--adopt-workflow", "practical-v1", "--dry-run", "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["review_allowance_reset"] is False
    assert path.read_bytes() == before
    assert cli.main(["decide", "synthetic", "--adopt-workflow", "practical-v1", "--json"]) == 1
    capsys.readouterr()
    assert (
        cli.main(
            [
                "decide",
                "synthetic",
                "--adopt-workflow",
                "practical-v1",
                "--rationale",
                "Actual owner opt-in in synthetic test",
                "--json",
            ]
        )
        == 0
    )
    after = writer.read_state(path)
    assert after["steps"] == json.loads(before)["steps"]
    assert after["decisions"]["workflow_contract"] == "practical-v1"


def test_practical_needs_revision_is_not_approved_by_a_disposition(tmp_path: Path):
    project, _, _, _, _ = practical_project(tmp_path)
    document = _seed_review(project, "challenge-findings-requirements.json")
    document["overall_assessment"] = "NEEDS_REVISION"
    (project / "challenge-findings-requirements.json").write_text(json.dumps(document))
    completion = importlib.import_module("apex_recall.commands.complete_step")
    error = completion._challenger_findings_invalid("synthetic", "1")
    assert "requires revision" in error
    assert "disposition is not closure" in error


def test_practical_closure_receipt_with_zero_must_fix_is_gate_ready_without_mutating_verdict(tmp_path: Path):
    project, writer, _, _, _ = practical_project(tmp_path)
    document = _seed_review(project, "challenge-findings-plan-closure1.json")
    document["overall_assessment"] = "NEEDS_REVISION"
    document["should_fix_count"] = 1
    finding = {
        "severity": "should_fix",
        "category": "waf_blind_spot",
        "claim": "Non-blocking closure should_fix",
        "evidence": "Evidence",
        "impact": "Impact",
        "artifact_section": "Section",
        "traces_to": [],
    }
    import hashlib

    identity = f"{finding['category']}|{finding['claim']}|{finding['artifact_section']}"
    finding["id"] = hashlib.sha256(identity.encode()).hexdigest()[:8]
    document["findings"] = [finding]
    (project / "challenge-findings-plan-closure1.json").write_text(json.dumps(document))
    state = writer.read_state(project / "00-session-state.json")
    state["decisions"].setdefault("review_cycles", {})["plan-cycle"] = {
        "step": "4",
        "artifact": "agent-output/synthetic/04-implementation-plan.md",
        "lens": "comprehensive",
        "pass_number": 1,
        "canonical_path": "agent-output/synthetic/challenge-findings-plan.json",
        "current_path": "challenge-findings-plan-closure1.json",
        "initial_id": "plan-r1",
        "projection": "0" * 64,
        "calls": 2,
        "max_calls": 2,
    }
    writer.write_state("synthetic", state)
    completion = importlib.import_module("apex_recall.commands.complete_step")
    assert completion._challenger_findings_invalid("synthetic", "4") is None


def test_scoped_holds_preserve_prod_and_account_for_shared_dependencies(tmp_path: Path):
    project, writer, _, module, _ = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    hold = {
        "input_id": "production_residency",
        "environments": ["prod"],
        "owner": "requirements-owner",
        "request_id": "human-prod-hold",
        "value": {"blocked_actions": ["plan-complete", "deploy"], "release_condition": "Verified EU target"},
    }
    module.record_input(data, hold)
    assert module.action_readiness(data, "plan-complete", ["dev"])["status"] == "current"
    assert module.action_readiness(data, "plan-complete", ["prod"])["status"] == "blocked"
    hold["value"]["shared_with"] = ["dev"]
    hold["request_id"] = "new-shared-dependency-response"
    module.record_input(data, hold)
    assert module.action_readiness(data, "plan-complete", ["dev"])["status"] == "blocked"
    assert module.action_readiness(data, "deploy", ["prod"])["permission_granted"] is False


def test_proceed_rechecks_view_revision_and_never_waives_stale_projection(tmp_path: Path, capsys):
    project, writer, cli, module, record = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    module.sync_views("synthetic", data, "3_5")
    writer.write_state("synthetic", data)
    current = writer.read_state(project / "00-session-state.json")
    module.check_views("synthetic", current, "3_5")
    competitor = writer.read_state(project / "00-session-state.json")
    module.record_input(competitor, {**record, "value": "Changed scope intent", "request_id": "new-owner-response"})
    writer.write_state("synthetic", competitor)
    with pytest.raises(ValueError, match="conflict"):
        writer.check_state_revision(current, project / "00-session-state.json")
    before = (project / "00-session-state.json").read_bytes()
    assert cli.main(["complete-step", "synthetic", "3_5", "--json"]) == 2
    assert (project / "00-session-state.json").read_bytes() == before


@pytest.mark.parametrize("command", ["complete-step", "transition"])
@pytest.mark.parametrize("exit_choice", [None, "implementation", "assessment_only"])
def test_step2_policy_gate_requires_explicit_assessment_only_exit(tmp_path: Path, command: str, exit_choice):
    project, writer, cli, module, record = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    _read_scope(module, data, {"subscription_id": "synthetic-subscription"})
    module.grant_phase(
        data, "2", {"request_id": "assessment-scope", "input_ids": [record["input_id"]], "environments": ["dev"]}
    )
    if exit_choice:
        data["decisions"]["assessment_exit"] = exit_choice
    data["steps"]["1"]["status"] = "complete"
    data["steps"]["2"]["status"] = "in_progress"
    module.sync_views("synthetic", data, "2")
    writer.write_state("synthetic", data)
    before = (project / "00-session-state.json").read_bytes()
    args = (
        ["complete-step", "synthetic", "2", "--json"]
        if command == "complete-step"
        else ["transition", "synthetic", "--from-step", "2", "--to-step", "3", "--complete", "--json"]
    )
    result = cli.main(args)
    assert result == (0 if exit_choice == "assessment_only" else 2)
    if exit_choice != "assessment_only":
        assert (project / "00-session-state.json").read_bytes() == before


@pytest.mark.parametrize("evidence_state", ["missing", "partial", "stale"])
def test_assessment_exit_preserves_implementation_policy_validation(tmp_path: Path, evidence_state: str):
    project, writer, module, data, index, snapshots = _multi_feasibility_project(tmp_path)
    module.bind_feasibility("synthetic", data, index)
    module.grant_phase(
        data, "2", {"request_id": "assessment-scope", "input_ids": ["azure_read_scope"], "environments": ["dev"]}
    )
    data["decisions"]["assessment_exit"] = "assessment_only"
    module.sync_views("synthetic", data, "2")
    writer.write_state("synthetic", data)
    if evidence_state == "missing":
        snapshots[1].unlink()
    else:
        snapshot = json.loads(snapshots[1].read_text())
        if evidence_state == "partial":
            snapshot["discovery_metadata"]["discovery_status"] = "PARTIAL"
        else:
            snapshot["discovery_metadata"]["discovered_at"] = "2000-01-01T00:00:00Z"
        snapshots[1].write_text(json.dumps(snapshot))
    data = writer.read_state(project / "00-session-state.json")
    module.check_views("synthetic", data, "2")
    data["decisions"]["assessment_exit"] = "implementation"
    with pytest.raises(ValueError):
        module.check_views("synthetic", data, "2")


def test_gap_only_cost_contract_never_becomes_zero_or_implementation_approval(tmp_path: Path):
    project, writer, cli, module, record = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    module.grant_phase(
        data, "2", {"request_id": "assessment-scope", "input_ids": [record["input_id"]], "environments": ["dev"]}
    )
    data["decisions"].update(assessment_exit="assessment_only", assessment_cost_status="not_assessed")
    report = project / "03-des-cost-estimate.md"
    report.write_text("# Cost not assessed\n\nUnknown SKUs and usage; no monetary total.\n")
    status_path = project / "02-assessment-cost-status.json"
    status = {"status": "NOT_ASSESSED", "reason": "Unknown SKU and usage", "evidence": ["diagram.svg"]}
    status_path.write_text(json.dumps(status))
    module.sync_views("synthetic", data, "2")
    writer.write_state("synthetic", data)
    module.check_views("synthetic", writer.read_state(project / "00-session-state.json"), "2")
    assert not (project / "02-cost-estimate.json").exists()
    before = (project / "00-session-state.json").read_bytes()
    assert cli.main(["complete-step", "synthetic", "2", "--json"]) == 2
    assert (project / "00-session-state.json").read_bytes() == before
    for field, value in [("status", "COMPLETE"), ("reason", " "), ("evidence", [])]:
        invalid = {**status, field: value}
        status_path.write_text(json.dumps(invalid))
        with pytest.raises(ValueError, match="Cost-status artifact"):
            module.check_views("synthetic", writer.read_state(project / "00-session-state.json"), "2")
    status_path.write_text(json.dumps(status))
    estimate = project / "02-cost-estimate.json"
    estimate.write_text('{"status":"FAILED"}')
    with pytest.raises(ValueError, match="cannot hide a pricing result"):
        module.check_views("synthetic", writer.read_state(project / "00-session-state.json"), "2")
    estimate.unlink()
    data = writer.read_state(project / "00-session-state.json")
    data["decisions"]["assessment_exit"] = "implementation"
    with pytest.raises(ValueError, match="Unpriced assessment"):
        module.check_views("synthetic", data, "2")
    data["decisions"]["assessment_exit"] = "assessment_only"
    module.grant_phase(
        data, "4", {"request_id": "plan-scope", "input_ids": [record["input_id"]], "environments": ["dev"]}
    )
    module.sync_views("synthetic", data, "4")
    writer.write_state("synthetic", data)
    with pytest.raises(ValueError, match="does not authorize implementation"):
        module.check_views("synthetic", writer.read_state(project / "00-session-state.json"), "4")


def _feasibility_snapshot(tmp_path: Path, snapshot: Path, subscription: str) -> dict:
    repo_root = Path(__file__).resolve().parents[3]
    source = repo_root / "plugins/apex/skills/apex-azure-governance-discovery/scripts"
    if not source.exists():
        source = repo_root / ".github/skills/apex-azure-governance-discovery/scripts"
    scripts = tmp_path / ".github/skills/apex-azure-governance-discovery/scripts"
    scripts.mkdir(parents=True, exist_ok=True)
    for name in ("discover.py", "render_governance.py"):
        shutil.copyfile(source / name, scripts / name)
    # Empty findings signature uses the same deterministic collector algorithm, not an invented approval.
    calculated = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys;sys.path.insert(0,sys.argv[1]);from render_governance import _completeness_signature;"
            "print(_completeness_signature([]))",
            str(scripts),
        ],
        text=True,
        capture_output=True,
        check=True,
    ).stdout.strip()
    envelope = {
        "schema_version": "governance-constraints-v1",
        "project": "synthetic",
        "subscription_id": subscription,
        "discovery_status": "COMPLETE",
        "findings": [],
        "discovery_options": {"include_defender_auto": True},
        "discovery_metadata": {
            "discovery_status": "COMPLETE",
            "discovered_at": datetime.now(UTC).isoformat(),
            "ttl_days": 7,
            "scope": {"subscription_id": subscription},
            "completeness_signature": calculated,
        },
    }
    snapshot.write_text(json.dumps(envelope))
    return envelope


def _read_scope(module, data: dict, scope: dict) -> None:
    module.record_input(
        data,
        {
            "input_id": "azure_read_scope",
            "value": {**scope, "policy_read_scope": "subscription-and-inherited"},
            "environments": ["dev"],
            "owner": "subscription-owner",
            "request_id": "read-scope-once",
        },
    )


def test_early_feasibility_reuses_scope_without_formal_governance_completion(tmp_path: Path):
    project, writer, _, module, _ = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    _read_scope(module, data, {"subscription_id": "synthetic-subscription"})
    snapshot = project / "04-policy-feasibility.json"
    envelope = _feasibility_snapshot(tmp_path, snapshot, "synthetic-subscription")
    module.bind_feasibility("synthetic", data, snapshot)
    assert "snapshots" not in data["metadata"]["policy_feasibility"]
    assert module.check_feasibility("synthetic", data) == "current"
    assert module.check_feasibility("synthetic", data) == "current"
    assert data["steps"]["3_5"]["status"] != "complete"
    assert data["decision_log"][-1]["input_id"] == "azure_read_scope"
    envelope["discovery_options"]["include_defender_auto"] = False
    snapshot.write_text(json.dumps(envelope))
    with pytest.raises(ValueError, match="incomplete"):
        module.check_feasibility("synthetic", data)


def _multi_feasibility_project(tmp_path: Path):
    project, writer, _, module, _ = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    _read_scope(module, data, {"subscription_ids": ["sub-a", "sub-b"]})
    snapshots = []
    for subscription in ("sub-a", "sub-b"):
        snapshot = project / f"04-policy-feasibility-{subscription}.json"
        _feasibility_snapshot(tmp_path, snapshot, subscription)
        snapshots.append(snapshot)
    index = project / "04-policy-feasibility.json"
    index.write_text(
        json.dumps(
            {
                "subscriptions": [
                    {"subscription_id": subscription, "path": snapshot.name}
                    for subscription, snapshot in zip(("sub-a", "sub-b"), snapshots, strict=True)
                ]
            }
        )
    )
    return project, writer, module, data, index, snapshots


def test_multi_subscription_feasibility_validates_every_snapshot_and_preserves_formal_gate(tmp_path: Path, monkeypatch):
    project, writer, module, data, index, snapshots = _multi_feasibility_project(tmp_path)
    offline = Mock(wraps=module.subprocess.run)
    monkeypatch.setattr(module.subprocess, "run", offline)
    module.bind_feasibility("synthetic", data, index)
    assert module.check_feasibility("synthetic", data) == "current"
    assert [call.args[0][call.args[0].index("--subscription") + 1] for call in offline.call_args_list] == [
        "sub-a",
        "sub-b",
        "sub-a",
        "sub-b",
    ]
    assert all("--validate-only" in call.args[0] for call in offline.call_args_list)
    binding = data["metadata"]["policy_feasibility"]
    assert binding["snapshots"] == {
        str(snapshot.relative_to(tmp_path)): writer.file_revision(snapshot) for snapshot in snapshots
    }
    assert all(snapshot in data.input_revisions for snapshot in [index, *snapshots])
    assert data["steps"]["3_5"]["status"] != "complete"
    assert data["decision_log"][-1]["input_id"] == "azure_read_scope"
    writer.write_state("synthetic", data)
    assert module.check_feasibility("synthetic", writer.read_state(project / "00-session-state.json")) == "current"


@pytest.mark.parametrize("broken_index", [0, 1])
@pytest.mark.parametrize("failure", ["missing", "stale", "failed", "partial", "scope", "signature"])
def test_multi_subscription_feasibility_blocks_any_missing_stale_or_failed_snapshot(
    tmp_path: Path, broken_index: int, failure: str
):
    _, _, module, data, index, snapshots = _multi_feasibility_project(tmp_path)
    module.bind_feasibility("synthetic", data, index)
    before = copy.deepcopy(data["metadata"]["policy_feasibility"])
    snapshot = snapshots[broken_index]
    envelope = json.loads(snapshot.read_text())
    if failure == "missing":
        snapshot.unlink()
    else:
        if failure == "stale":
            envelope["discovery_metadata"]["discovered_at"] = "2000-01-01T00:00:00+00:00"
        elif failure in ("failed", "partial"):
            envelope["discovery_status"] = failure.upper()
        elif failure == "scope":
            envelope["subscription_id"] = "different-subscription"
        else:
            envelope["discovery_metadata"]["completeness_signature"] = "invalid"
        snapshot.write_text(json.dumps(envelope))
    for operation in (module.check_feasibility, lambda project, state: module.bind_feasibility(project, state, index)):
        with pytest.raises(ValueError, match="missing|incomplete"):
            operation("synthetic", data)
        assert data["metadata"]["policy_feasibility"] == before


def test_multi_subscription_feasibility_hash_binds_children_and_requires_scope_refresh(tmp_path: Path):
    _, _, module, data, index, snapshots = _multi_feasibility_project(tmp_path)
    module.bind_feasibility("synthetic", data, index)
    snapshots[1].write_text(snapshots[1].read_text() + "\n")
    with pytest.raises(ValueError, match="subscription evidence changed"):
        module.check_feasibility("synthetic", data)
    module.bind_feasibility("synthetic", data, index)
    assert module.check_feasibility("synthetic", data) == "current"
    data["decisions"]["material_inputs"]["azure_read_scope"]["value"]["subscription_ids"].append("sub-c")
    with pytest.raises(ValueError, match="scope changed"):
        module.check_feasibility("synthetic", data)
    with pytest.raises(ValueError, match="cover exactly"):
        module.bind_feasibility("synthetic", data, index)


@pytest.mark.parametrize("failure", ["failed", "missing"])
def test_multi_subscription_feasibility_checks_remaining_subscriptions_after_validation_failure(
    tmp_path: Path, monkeypatch, failure: str
):
    _, _, module, data, index, snapshots = _multi_feasibility_project(tmp_path)
    if failure == "missing":
        snapshots[0].unlink()
    else:
        envelope = json.loads(snapshots[0].read_text())
        envelope["discovery_status"] = "FAILED"
        snapshots[0].write_text(json.dumps(envelope))
    offline = Mock(wraps=module.subprocess.run)
    monkeypatch.setattr(module.subprocess, "run", offline)
    with pytest.raises(ValueError, match="incomplete"):
        module.bind_feasibility("synthetic", data, index)
    assert [call.args[0][call.args[0].index("--subscription") + 1] for call in offline.call_args_list] == (
        ["sub-b"] if failure == "missing" else ["sub-a", "sub-b"]
    )
    assert "policy_feasibility" not in data.get("metadata", {})


@pytest.mark.parametrize(
    "scope",
    [
        {},
        {"subscription_ids": []},
        {"subscription_ids": "sub-a"},
        {"subscription_ids": ["sub-a", "SUB-A"]},
        {"subscription_ids": ["sub-a", ""]},
        {"subscription_ids": ["sub-a", None]},
        {"subscription_ids": ["sub-a", " sub-b"]},
        {"subscription_id": "sub-a", "subscription_ids": ["sub-a"]},
    ],
)
def test_feasibility_rejects_invalid_or_ambiguous_subscription_scope(tmp_path: Path, scope: dict):
    project, writer, _, module, _ = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    _read_scope(module, data, scope)
    with pytest.raises(ValueError, match="subscription IDs"):
        module.bind_feasibility("synthetic", data, project / "nonexistent.json")
    assert "policy_feasibility" not in data.get("metadata", {})


@pytest.mark.parametrize("failure", ["missing", "extra", "duplicate", "shared", "absolute", "escape", "symlink"])
def test_multi_subscription_feasibility_rejects_incomplete_or_unsafe_index(tmp_path: Path, failure: str):
    _, _, module, data, index, snapshots = _multi_feasibility_project(tmp_path)
    document = json.loads(index.read_text())
    entries = document["subscriptions"]
    if failure == "missing":
        entries.pop()
    elif failure == "extra":
        entries.append({"subscription_id": "sub-c", "path": "sub-c.json"})
    elif failure == "duplicate":
        entries.append(entries[0])
    elif failure == "shared":
        entries[1]["path"] = entries[0]["path"]
    elif failure == "absolute":
        entries[1]["path"] = str(snapshots[1])
    elif failure == "escape":
        entries[1]["path"] = "../../../outside.json"
    else:
        link = index.parent / "symlink.json"
        try:
            link.symlink_to(snapshots[1])
        except OSError:
            pytest.skip("File symlinks require Developer Mode or elevated privileges on Windows")
        entries[1]["path"] = link.name
    index.write_text(json.dumps(document))
    with pytest.raises(ValueError, match="cover exactly|Duplicate|distinct|index-relative|workspace"):
        module.bind_feasibility("synthetic", data, index)
    assert "policy_feasibility" not in data.get("metadata", {})


def test_handoff_auto_selects_active_project_and_emits_deterministic_contract(tmp_path: Path, capsys):
    project, writer, cli, _, _ = practical_project(tmp_path)
    data = writer.read_state(project / "00-session-state.json")
    data["current_step"] = 4
    data["decisions"]["iac_tool"] = "bicep"
    data["decisions"]["design_artifacts"] = "skip"
    for k in ("5", "6", "7"):
        data["steps"][k]["status"] = "pending"
    data["steps"]["1"]["status"] = "complete"
    data["steps"]["2"]["status"] = "complete"
    data["steps"]["3_5"]["status"] = "complete"
    data["steps"]["4"]["status"] = "in_progress"
    data["steps"]["4"]["sub_step"] = "phase_iac_planner_handoff"
    (project / "01-requirements.md").write_text("# req")
    (project / "02-architecture-assessment.md").write_text("# arch")
    (project / "04-governance-constraints.json").write_text("{}")
    writer.write_state("synthetic", data)

    assert cli.main(["handoff", "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["status"] == "BLOCKED"
    assert payload["blocked_prerequisites"][0]["step"] == "3_5"
    assert payload["next_action"]["kind"] == "recover_prerequisites"
    assert payload["project"] == "synthetic"
    assert payload["auto_selected"] is True
    assert payload["active_step"] == "4"
    assert payload["next_owner"] == "IaC Planner"
    assert payload["checkpoint"] == "phase_iac_planner_handoff"
    assert payload["resume_command"] == "/apex-resume synthetic"
    assert "agent-output/synthetic/02-architecture-assessment.md" in payload["frozen_artifacts"]


def test_multipass_closure_shares_cycle_and_passes_gate_validation(tmp_path: Path, monkeypatch):
    project, writer, cli, module, _ = practical_project(tmp_path)
    state = writer.read_state(project / "00-session-state.json")
    module.record_input(
        state,
        {
            "input_id": "step1_requirements_discovery",
            "value": "iac_tool=bicep; region=swedencentral",
            "environments": ["dev"],
            "owner": "project-owner",
            "request_id": "req-step1",
        },
    )
    module.grant_phase(
        state,
        "1",
        {"request_id": "req-step1", "input_ids": ["step1_requirements_discovery"], "environments": ["dev"]},
    )
    module.sync_views("synthetic", state, "1")
    writer.write_state("synthetic", state)

    artifact = project / "01-requirements.md"
    artifact.write_text("# Requirements\n")
    reviews_dir = project / "reviews"
    reviews_dir.mkdir(parents=True, exist_ok=True)
    sidecar = reviews_dir / "challenge-findings-requirements.json"
    assessment_file = project / "_meta" / "assessment-step-1.json"
    if not assessment_file.exists():
        assessment_file = project / "assessment-step-1.json"
    supporting_rel = str(assessment_file.relative_to(tmp_path)).replace("\\", "/")

    monkeypatch.setattr(
        module.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
    )

    def run_audit(attempt_id: str, outcome: str, request: dict, *extra: str) -> int:
        req_file = tmp_path / f"{attempt_id}.json"
        req_file.write_text(json.dumps(request))
        return cli.main(
            [
                "review-audit",
                "synthetic",
                "1",
                "--attempt-id",
                attempt_id,
                "--attempt-kind",
                "invocation",
                "--attempt-outcome",
                outcome,
                "--review-request",
                str(req_file),
                *extra,
            ]
        )

    pass1_req = {
        "request_id": "req-pass1",
        "step": "1",
        "project_name": "synthetic",
        "artifact_path": "agent-output/synthetic/01-requirements.md",
        "review_focus": "comprehensive",
        "pass_number": 1,
        "output_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
        "prior_findings": None,
        "supporting_inputs": [{"path": supporting_rel, "sha256": writer.file_revision(assessment_file)}],
    }
    assert run_audit("req-pass1", "started", pass1_req) == 0
    assert run_audit("req-pass1", "completed", pass1_req, "--review-output", "nonempty") == 0

    pass2_req = {
        **pass1_req,
        "request_id": "req-pass2",
        "pass_number": 2,
        "prior_findings": [{"id": "F-01", "severity": "must_fix"}],
    }
    assert run_audit("req-pass2", "started", pass2_req, "--closure-of", "req-pass1") == 0
    sidecar.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "challenged_artifact": "agent-output/synthetic/01-requirements.md",
                "artifact_type": "requirements",
                "review_focus": "comprehensive",
                "pass_number": 2,
                "overall_assessment": "APPROVED",
                "risk_level": "low",
                "must_fix_count": 0,
                "findings": [],
                "review_execution": {"request_id": "req-pass2"},
            }
        )
    )
    assert (
        run_audit(
            "req-pass2",
            "completed",
            pass2_req,
            "--closure-of",
            "req-pass1",
            "--review-output",
            "nonempty",
            "--review-result",
            str(sidecar),
        )
        == 0
    )

    updated = writer.read_state(project / "00-session-state.json")
    cycles = updated["decisions"]["review_cycles"]
    assert len(cycles) == 1
    cycle = next(iter(cycles.values()))
    assert cycle["calls"] == 2
    assert cycle["current_pass_number"] == 2
    assert cycle["current_request_id"] == "req-pass2"

    completion = importlib.import_module("apex_recall.commands.complete_step")
    validator_stub = tmp_path / "tools" / "scripts" / "validate-challenger-findings.mjs"
    validator_stub.parent.mkdir(parents=True, exist_ok=True)
    validator_stub.write_text("// stub\n")
    monkeypatch.setattr(
        completion.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
    )
    assert completion._challenger_findings_invalid("synthetic", "1") is None

    # Spoofed/unattributed Pass 2 receipt must be rejected
    sidecar.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "challenged_artifact": "agent-output/synthetic/01-requirements.md",
                "artifact_type": "requirements",
                "review_focus": "comprehensive",
                "pass_number": 2,
                "overall_assessment": "APPROVED",
                "risk_level": "low",
                "must_fix_count": 0,
                "findings": [],
                "review_execution": {"request_id": "spoofed-id"},
            }
        )
    )
    assert "required pass-1 review is invalid" in (completion._challenger_findings_invalid("synthetic", "1") or "")


def test_legacy_split_cycles_resolve_only_when_latest_completed_and_fail_closed_otherwise(tmp_path: Path, monkeypatch):
    project, writer, _, module, _ = practical_project(tmp_path)
    artifact = project / "01-requirements.md"
    artifact.write_text("# Requirements\n")
    reviews_dir = project / "reviews"
    reviews_dir.mkdir(parents=True, exist_ok=True)
    sidecar = reviews_dir / "challenge-findings-requirements.json"
    sidecar.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "challenged_artifact": "agent-output/synthetic/01-requirements.md",
                "artifact_type": "requirements",
                "review_focus": "comprehensive",
                "pass_number": 2,
                "overall_assessment": "APPROVED",
                "risk_level": "low",
                "must_fix_count": 0,
                "findings": [],
                "review_execution": {"request_id": "pass2-pub"},
            }
        )
    )

    state = writer.read_state(project / "00-session-state.json")
    pass1_key = module.legacy_cycle_identity(
        {
            "step": "1",
            "artifact_path": "agent-output/synthetic/01-requirements.md",
            "review_focus": "comprehensive",
            "pass_number": 1,
        }
    )
    pass2_key = module.legacy_cycle_identity(
        {
            "step": "1",
            "artifact_path": "agent-output/synthetic/01-requirements.md",
            "review_focus": "comprehensive",
            "pass_number": 2,
        }
    )
    state["decisions"]["review_cycles"] = {
        pass1_key: {
            "step": "1",
            "artifact": "agent-output/synthetic/01-requirements.md",
            "lens": "comprehensive",
            "pass_number": 1,
            "canonical_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
            "initial_id": "pass1",
            "projection": "0" * 64,
            "calls": 1,
            "max_calls": 2,
        },
        pass2_key: {
            "step": "1",
            "artifact": "agent-output/synthetic/01-requirements.md",
            "lens": "comprehensive",
            "pass_number": 2,
            "canonical_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
            "initial_id": "pass2",
            "projection": "0" * 64,
            "calls": 1,
            "max_calls": 2,
            "publication_retries": 1,
            "current_path": "challenge-findings-requirements.json",
            "current_artifact": "agent-output/synthetic/01-requirements.md",
        },
    }
    state["review_attempts"] = [
        {
            "schema_version": "review-attempt-v1",
            "id": "pass2-pub",
            "step": "1",
            "kind": "publication-retry",
            "input_digest": "a" * 64,
            "outcome": "completed",
            "review_output": "nonempty",
            "output_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
            "retry_of": "pass2",
            "recorded_at": "2026-12-07T08:29:30Z",
            "cycle_id": pass2_key,
        }
    ]
    writer.write_state("synthetic", state)

    gates = [("01-requirements.md", "challenge-findings-requirements.json")]
    assert module.cycle_paths(state, "1", gates) == gates
    completion = importlib.import_module("apex_recall.commands.complete_step")
    validator_stub = tmp_path / "tools" / "scripts" / "validate-challenger-findings.mjs"
    validator_stub.parent.mkdir(parents=True, exist_ok=True)
    validator_stub.write_text("// stub\n")
    monkeypatch.setattr(
        completion.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
    )
    assert completion._challenger_findings_invalid("synthetic", "1") is None

    # Abandoned/unpublished Pass 2 (Pass 1 holds current_path, Pass 2 does not) must fail closed
    abandoned = copy.deepcopy(state)
    abandoned["decisions"]["review_cycles"][pass1_key]["current_path"] = "challenge-findings-requirements.json"
    del abandoned["decisions"]["review_cycles"][pass2_key]["current_path"]
    with pytest.raises(ValueError, match="Ambiguous current review cycle"):
        module.cycle_paths(abandoned, "1", gates)

    # Both cycles holding current_path must fail closed
    both_selected = copy.deepcopy(state)
    both_selected["decisions"]["review_cycles"][pass1_key]["current_path"] = "challenge-findings-requirements.json"
    with pytest.raises(ValueError, match="Ambiguous current review cycle"):
        module.cycle_paths(both_selected, "1", gates)

    # Missing completed attempt for Pass 2 must fail closed
    no_attempt = copy.deepcopy(state)
    no_attempt["review_attempts"] = []
    with pytest.raises(ValueError, match="Ambiguous current review cycle"):
        module.cycle_paths(no_attempt, "1", gates)


def test_legacy_hashed_cycle_is_reused_by_pass2_preserving_retry_budget(tmp_path: Path, monkeypatch):
    project, writer, cli, module, _ = practical_project(tmp_path)
    state = writer.read_state(project / "00-session-state.json")
    module.record_input(
        state,
        {
            "input_id": "step1_requirements_discovery",
            "value": "iac_tool=bicep; region=swedencentral",
            "environments": ["dev"],
            "owner": "project-owner",
            "request_id": "req-step1",
        },
    )
    module.grant_phase(
        state,
        "1",
        {"request_id": "req-step1", "input_ids": ["step1_requirements_discovery"], "environments": ["dev"]},
    )
    binding = module.sync_views("synthetic", state, "1")
    legacy_key = module.legacy_cycle_identity(
        {
            "step": "1",
            "artifact_path": "agent-output/synthetic/01-requirements.md",
            "review_focus": "comprehensive",
            "pass_number": 1,
        }
    )
    state["decisions"]["review_cycles"] = {
        legacy_key: {
            "step": "1",
            "artifact": "agent-output/synthetic/01-requirements.md",
            "lens": "comprehensive",
            "pass_number": 1,
            "canonical_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
            "initial_id": "legacy-p1",
            "projection": binding["projection_sha256"],
            "calls": 1,
            "max_calls": 2,
            "publication_retries": 1,
        }
    }
    state["review_attempts"] = [
        {
            "schema_version": "review-attempt-v1",
            "id": "legacy-p1",
            "step": "1",
            "kind": "invocation",
            "input_digest": "a" * 64,
            "outcome": "completed",
            "review_output": "nonempty",
            "output_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
            "retry_of": None,
            "recorded_at": "2026-12-07T08:00:00Z",
            "cycle_id": legacy_key,
        }
    ]
    writer.write_state("synthetic", state)

    (project / "01-requirements.md").write_text("# Requirements\n")
    assessment_file = project / "_meta" / "assessment-step-1.json"
    if not assessment_file.exists():
        assessment_file = project / "assessment-step-1.json"
    supporting_rel = str(assessment_file.relative_to(tmp_path)).replace("\\", "/")
    monkeypatch.setattr(
        module.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
    )

    pass2_req = tmp_path / "pass2.json"
    pass2_req.write_text(
        json.dumps(
            {
                "request_id": "legacy-p2",
                "step": "1",
                "project_name": "synthetic",
                "artifact_path": "agent-output/synthetic/01-requirements.md",
                "review_focus": "comprehensive",
                "pass_number": 2,
                "output_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
                "prior_findings": [{"id": "F-01", "severity": "must_fix"}],
                "supporting_inputs": [{"path": supporting_rel, "sha256": writer.file_revision(assessment_file)}],
            }
        )
    )
    assert (
        cli.main(
            [
                "review-audit",
                "synthetic",
                "1",
                "--attempt-id",
                "legacy-p2",
                "--attempt-kind",
                "invocation",
                "--attempt-outcome",
                "started",
                "--closure-of",
                "legacy-p1",
                "--review-request",
                str(pass2_req),
            ]
        )
        == 0
    )
    updated = writer.read_state(project / "00-session-state.json")
    assert list(updated["decisions"]["review_cycles"]) == [legacy_key]
    assert updated["decisions"]["review_cycles"][legacy_key]["calls"] == 2
    assert updated["decisions"]["review_cycles"][legacy_key]["publication_retries"] == 1

    # Publication retry allowance remains exhausted on Pass 2
    pub_req = tmp_path / "pass2-pub.json"
    pub_req.write_text(
        json.dumps(
            {
                "request_id": "legacy-p2-pub",
                "step": "1",
                "project_name": "synthetic",
                "artifact_path": "agent-output/synthetic/01-requirements.md",
                "review_focus": "comprehensive",
                "pass_number": 2,
                "output_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
                "prior_findings": [{"id": "F-01", "severity": "must_fix"}],
                "supporting_inputs": [{"path": supporting_rel, "sha256": writer.file_revision(assessment_file)}],
            }
        )
    )
    assert (
        cli.main(
            [
                "review-audit",
                "synthetic",
                "1",
                "--attempt-id",
                "legacy-p2-pub",
                "--attempt-kind",
                "publication-retry",
                "--attempt-outcome",
                "started",
                "--retry-of",
                "legacy-p2",
                "--review-request",
                str(pub_req),
            ]
        )
        != 0
    )


def test_completed_review_result_defaults_review_output_nonempty_and_rejects_contradiction(tmp_path: Path, monkeypatch):
    project, writer, cli, module, _ = practical_project(tmp_path)
    state = writer.read_state(project / "00-session-state.json")
    module.record_input(
        state,
        {
            "input_id": "step1_requirements_discovery",
            "value": "iac_tool=bicep; region=swedencentral",
            "environments": ["dev"],
            "owner": "project-owner",
            "request_id": "req-step1",
        },
    )
    module.grant_phase(
        state,
        "1",
        {"request_id": "req-step1", "input_ids": ["step1_requirements_discovery"], "environments": ["dev"]},
    )
    module.sync_views("synthetic", state, "1")
    writer.write_state("synthetic", state)

    (project / "01-requirements.md").write_text("# Requirements\n")
    reviews_dir = project / "reviews"
    reviews_dir.mkdir(parents=True, exist_ok=True)
    sidecar_p1 = reviews_dir / "challenge-findings-requirements.json"
    sidecar_p2 = reviews_dir / "challenge-findings-requirements-closure.json"
    assessment_file = project / "_meta" / "assessment-step-1.json"
    if not assessment_file.exists():
        assessment_file = project / "assessment-step-1.json"
    supporting_rel = str(assessment_file.relative_to(tmp_path)).replace("\\", "/")

    monkeypatch.setattr(
        module.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
    )

    def run_audit(attempt_id: str, outcome: str, request: dict, *extra: str) -> int:
        req_file = tmp_path / f"{attempt_id}.json"
        req_file.write_text(json.dumps(request))
        return cli.main(
            [
                "review-audit",
                "synthetic",
                "1",
                "--attempt-id",
                attempt_id,
                "--attempt-kind",
                "invocation",
                "--attempt-outcome",
                outcome,
                "--review-request",
                str(req_file),
                *extra,
            ]
        )

    pass1_req = {
        "request_id": "req-pass1",
        "step": "1",
        "project_name": "synthetic",
        "artifact_path": "agent-output/synthetic/01-requirements.md",
        "review_focus": "comprehensive",
        "pass_number": 1,
        "output_path": "agent-output/synthetic/reviews/challenge-findings-requirements.json",
        "prior_findings": None,
        "supporting_inputs": [{"path": supporting_rel, "sha256": writer.file_revision(assessment_file)}],
    }
    sidecar_p1.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "challenged_artifact": "agent-output/synthetic/01-requirements.md",
                "artifact_type": "requirements",
                "review_focus": "comprehensive",
                "pass_number": 1,
                "overall_assessment": "APPROVED",
                "risk_level": "low",
                "must_fix_count": 0,
                "findings": [{"id": "S-01", "severity": "should_fix"}],
                "review_execution": {"request_id": "req-pass1"},
            }
        )
    )
    assert run_audit("req-pass1", "started", pass1_req) == 0
    assert run_audit("req-pass1", "completed", pass1_req, "--review-output", "nonempty", "--review-result", str(sidecar_p1)) == 0

    pass2_req = {
        **pass1_req,
        "request_id": "req-pass2-implicit-nonempty",
        "pass_number": 2,
        "output_path": "agent-output/synthetic/reviews/challenge-findings-requirements-closure.json",
        "prior_findings": [{"id": "S-01", "severity": "should_fix"}],
    }
    sidecar_p2.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "challenged_artifact": "agent-output/synthetic/01-requirements.md",
                "artifact_type": "requirements",
                "review_focus": "comprehensive",
                "pass_number": 2,
                "overall_assessment": "APPROVED",
                "risk_level": "low",
                "must_fix_count": 0,
                "findings": [],
                "review_execution": {"request_id": "req-pass2-implicit-nonempty"},
            }
        )
    )
    assert run_audit("req-pass2-implicit-nonempty", "started", pass2_req, "--closure-of", "req-pass1") == 0

    # Contradictory --review-output empty with --review-result must fail closed
    assert (
        run_audit(
            "req-pass2-implicit-nonempty",
            "completed",
            pass2_req,
            "--closure-of",
            "req-pass1",
            "--review-output",
            "empty",
            "--review-result",
            str(sidecar_p2),
        )
        != 0
    )

    # Omitting --review-output while providing validated --review-result defaults review_output="nonempty"
    assert (
        run_audit(
            "req-pass2-implicit-nonempty",
            "completed",
            pass2_req,
            "--closure-of",
            "req-pass1",
            "--review-result",
            str(sidecar_p2),
        )
        == 0
    )
    updated = writer.read_state(project / "00-session-state.json")
    assert updated["review_attempts"][-1]["review_output"] == "nonempty"

    completion = importlib.import_module("apex_recall.commands.complete_step")
    validator_stub = tmp_path / "tools" / "scripts" / "validate-challenger-findings.mjs"
    validator_stub.parent.mkdir(parents=True, exist_ok=True)
    validator_stub.write_text("// stub\n")
    monkeypatch.setattr(
        completion.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
    )
    assert completion._challenger_findings_invalid("synthetic", "1") is None


