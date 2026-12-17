"""Corp assumptions cannot become tenant evidence; private scope never enters project artifacts."""

import gzip
import importlib
import json
import os
import stat
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from .test_practical import _feasibility_snapshot, _read_scope, practical_project

TENANT = "11111111-1111-1111-1111-111111111111"
SUBSCRIPTION = "22222222-2222-2222-2222-222222222222"


def baseline(root: Path) -> Path:
    path = root / ".github/data/alz-corp-policy-baseline.json.gz"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(
        gzip.compress(
            json.dumps(
                {
                    "baseline_kind": "alz-corp-default",
                    "coverage_status": "COMPLETE",
                    "subscriptions": {
                        "synthetic": {
                            "source": "alz-corp-default",
                            "discovery_status": "COMPLETE",
                            "discovery_options": {"include_defender_auto": True},
                            "provenance": {"verified_against_tenant": False},
                        }
                    },
                }
            ).encode()
        )
    )
    return path


def provenance() -> list[str]:
    return ["--owner", "platform-owner", "--request-id", "actual-native-response", "--environment", "dev"]


def capture(cli, monkeypatch, tmp_path: Path, capsys) -> dict:
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path.parent / f"{tmp_path.name}-private"))
    assert (
        cli.main(
            [
                "policy-source",
                "synthetic",
                "--tenant",
                TENANT,
                "--subscription",
                SUBSCRIPTION,
                "--authorize-policy-read",
                *provenance(),
                "--json",
            ]
        )
        == 0
    )
    return json.loads(capsys.readouterr().out)


def phase(module, writer, step: str) -> dict:
    data = writer.read_state(writer.session_state_path("synthetic"))
    module.grant_phase(
        data, step, {"request_id": "actual-stage-scope", "input_ids": ["policy_source"], "environments": ["dev"]}
    )
    module.sync_views("synthetic", data, step)
    writer.write_state("synthetic", data)
    return writer.read_state(writer.session_state_path("synthetic"))


def test_explicit_corp_acceptance_allows_architecture_but_not_implementation(tmp_path: Path):
    _, writer, cli, module, _ = practical_project(tmp_path)
    baseline(tmp_path)
    assert cli.main(["policy-source", "synthetic", "--assumed-corp", *provenance(), "--json"]) == 0
    data = phase(module, writer, "2")
    assert module.check_feasibility("synthetic", data) == "assumed_corp_not_tenant_verified"
    module.check_views("synthetic", data, "2")
    for step in ("4", "5", "6"):
        with pytest.raises(ValueError, match="Tenant-verified"):
            module.check_views("synthetic", phase(module, writer, step), step)
    gate = importlib.import_module("apex_recall.risk_gate")
    for step in ("5", "6"):
        with pytest.raises(ValueError, match="Tenant-verified"):
            gate.check_entry("synthetic", data, step, SimpleNamespace())


def test_new_policy_contract_does_not_allow_missing_source_or_silent_assumption(tmp_path: Path):
    _, writer, _, module, record = practical_project(tmp_path)
    data = writer.read_state(writer.session_state_path("synthetic"))
    data["decisions"]["policy_evidence_contract"] = "corp-policy-v1"
    module.grant_phase(data, "2", {"request_id": "stage", "input_ids": [record["input_id"]], "environments": ["dev"]})
    module.sync_views("synthetic", data, "2")
    writer.write_state("synthetic", data)
    with pytest.raises(ValueError, match="explicitly accept Corp"):
        module.check_views("synthetic", writer.read_state(writer.session_state_path("synthetic")), "2")


def test_changed_baseline_requires_new_explicit_acceptance(tmp_path: Path):
    _, writer, cli, module, _ = practical_project(tmp_path)
    path = baseline(tmp_path)
    assert cli.main(["policy-source", "synthetic", "--assumed-corp", *provenance()]) == 0
    path.write_bytes(path.read_bytes() + b"changed")
    with pytest.raises(ValueError, match="missing or changed"):
        module.check_feasibility("synthetic", writer.read_state(writer.session_state_path("synthetic")))


def test_private_capture_uses_real_native_values_without_repository_identifiers(tmp_path: Path, monkeypatch, capsys):
    project, writer, cli, _, _ = practical_project(tmp_path)
    output = capture(cli, monkeypatch, tmp_path, capsys)
    scope = Path(output["scope_file"])
    assert not scope.is_relative_to(tmp_path)
    if os.name != "nt":
        assert stat.S_IMODE(scope.stat().st_mode) == 0o600
    assert json.loads(scope.read_text())["subscription_ids"] == [SUBSCRIPTION]
    index = json.loads(Path(output["evidence_path"]).read_text())
    assert index == {"subscriptions": [{"subscription_id": SUBSCRIPTION, "path": "subscription-1.json"}]}
    assert cli.main(["policy-source", "synthetic", "--show-private-scope", "--json"]) == 0
    assert "scope_file" in json.loads(capsys.readouterr().out)
    for path in project.rglob("*"):
        if path.is_file() and path.suffix in (".json", ".md"):
            contents = path.read_text()
            assert TENANT not in contents
            assert SUBSCRIPTION not in contents
    assert SUBSCRIPTION not in json.dumps(output)
    assert writer.read_state(writer.session_state_path("synthetic"))["decisions"]["policy_evidence_contract"]


def test_private_feasibility_binds_real_snapshots_without_public_raw_evidence(tmp_path: Path, monkeypatch, capsys):
    _, writer, cli, module, _ = practical_project(tmp_path)
    output = capture(cli, monkeypatch, tmp_path, capsys)
    directory = Path(output["directory"])
    snapshot = directory / "subscription-1.json"
    _feasibility_snapshot(tmp_path, snapshot, SUBSCRIPTION)
    snapshot.chmod(0o600)
    index = directory / "04-policy-feasibility.json"
    index.write_text(json.dumps({"subscriptions": [{"subscription_id": SUBSCRIPTION, "path": snapshot.name}]}))
    index.chmod(0o600)
    data = writer.read_state(writer.session_state_path("synthetic"))
    module.bind_feasibility("synthetic", data, index)
    writer.write_state("synthetic", data)
    current = writer.read_state(writer.session_state_path("synthetic"))
    assert module.check_feasibility("synthetic", current) == "current"
    assert SUBSCRIPTION not in json.dumps(current)
    snapshot.write_text(snapshot.read_text().replace("COMPLETE", "PARTIAL"))
    with pytest.raises(ValueError, match="incomplete, stale"):
        module.check_feasibility("synthetic", writer.read_state(writer.session_state_path("synthetic")))


@pytest.mark.parametrize("private", [False, True])
def test_assumed_envelope_cannot_be_bound_as_tenant_verified(tmp_path: Path, monkeypatch, capsys, private):
    project, writer, cli, module, _ = practical_project(tmp_path)
    if private:
        output = capture(cli, monkeypatch, tmp_path, capsys)
        snapshot = Path(output["directory"]) / "subscription-1.json"
    else:
        snapshot = project / "04-policy-feasibility.json"
    envelope = _feasibility_snapshot(tmp_path, snapshot, SUBSCRIPTION)
    envelope["source"] = "alz-corp-default"
    snapshot.write_text(json.dumps(envelope))
    snapshot.chmod(0o600)
    data = writer.read_state(writer.session_state_path("synthetic"))
    if private:
        index = snapshot.with_name("04-policy-feasibility.json")
        index.write_text(json.dumps({"subscriptions": [{"subscription_id": SUBSCRIPTION, "path": snapshot.name}]}))
        index.chmod(0o600)
        snapshot = index
    else:
        _read_scope(module, data, {"subscription_id": SUBSCRIPTION})
    with pytest.raises(ValueError, match="Assumed Corp evidence"):
        module.bind_feasibility("synthetic", data, snapshot)


def test_private_scope_change_and_wrong_current_tenant_block_without_identifier_output(
    tmp_path: Path, monkeypatch, capsys
):
    _, writer, cli, module, _ = practical_project(tmp_path)
    output = capture(cli, monkeypatch, tmp_path, capsys)
    policy = importlib.import_module("apex_recall.policy_source")
    monkeypatch.setattr(policy.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=0, stdout=SUBSCRIPTION)))
    assert cli.main(["policy-source", "synthetic", "--verify-tenant", "--json"]) == 1
    assert SUBSCRIPTION not in capsys.readouterr().err
    scope = Path(output["scope_file"])
    scope.write_text(scope.read_text().replace(TENANT, SUBSCRIPTION))
    with pytest.raises(ValueError, match="changed or differently authorized"):
        policy.private_scope("synthetic", writer.read_state(writer.session_state_path("synthetic")))


def test_capture_requires_actual_consent_and_rejects_repository_private_store(tmp_path: Path, monkeypatch, capsys):
    _, _, cli, _, _ = practical_project(tmp_path)
    assert (
        cli.main(["policy-source", "synthetic", "--tenant", TENANT, "--subscription", SUBSCRIPTION, *provenance()]) == 1
    )
    capsys.readouterr()
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "private"))
    assert (
        cli.main(
            [
                "policy-source",
                "synthetic",
                "--tenant",
                TENANT,
                "--subscription",
                SUBSCRIPTION,
                "--authorize-policy-read",
                *provenance(),
            ]
        )
        == 1
    )
    assert "outside the repository" in capsys.readouterr().err


def test_python_and_node_resolve_only_current_private_governance_contract(tmp_path: Path, monkeypatch, capsys):
    project, writer, cli, _, _ = practical_project(tmp_path)
    output = capture(cli, monkeypatch, tmp_path, capsys)
    contract = Path(output["directory"]) / "04-governance-constraints.json"
    _feasibility_snapshot(tmp_path, contract, SUBSCRIPTION)
    contract.chmod(0o600)
    assert writer.resolve_contract_path(project, contract.name) == contract
    helper = Path(__file__).resolve().parents[3] / "tools/scripts/_lib/project-paths.mjs"
    command = [
        "node",
        "--input-type=module",
        "-e",
        "const {resolveContractPath}=await import(process.argv[1]);"
        "console.log(resolveContractPath(process.argv[2],process.argv[3]));",
        helper.as_uri(),
        str(project),
        contract.name,
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=True)
    assert result.stdout.strip() == str(contract)
    if os.name != "nt":
        contract.chmod(0o644)
        with pytest.raises(ValueError, match="owner-only"):
            writer.resolve_contract_path(project, contract.name)
        assert subprocess.run(command, capture_output=True, check=False).returncode != 0


@pytest.mark.parametrize("step", ["5", "6"])
def test_dev_policy_evidence_cannot_start_a_prod_phase(tmp_path: Path, monkeypatch, capsys, step: str):
    _, writer, cli, module, _ = practical_project(tmp_path)
    output = capture(cli, monkeypatch, tmp_path, capsys)
    directory = Path(output["directory"])
    snapshot = directory / "subscription-1.json"
    _feasibility_snapshot(tmp_path, snapshot, SUBSCRIPTION)
    snapshot.chmod(0o600)
    data = writer.read_state(writer.session_state_path("synthetic"))
    module.bind_feasibility("synthetic", data, Path(output["evidence_path"]))
    module.record_input(
        data,
        {
            "input_id": "prod_work",
            "value": "Approved production work, but no production policy-read authorization",
            "environments": ["prod"],
            "owner": "platform-owner",
            "request_id": "prod-work-request",
        },
    )
    for prerequisite in ("1", "2", "3_5", "4", "5"):
        if prerequisite != step:
            data["steps"].setdefault(prerequisite, {}).update(status="complete", completed_environments=["dev"])
    data["steps"]["3"] = {"status": "skipped"}
    data["steps"][step] = {"status": "pending"}
    module.grant_phase(data, step, {"request_id": "prod-stage", "input_ids": ["prod_work"], "environments": ["prod"]})
    writer.write_state("synthetic", data)
    before = writer.session_state_path("synthetic").read_bytes()
    assert cli.main(["start-step", "synthetic", step, "--json"]) == 2
    assert "policy source/read inputs" in json.loads(capsys.readouterr().out)["error"]
    assert writer.session_state_path("synthetic").read_bytes() == before

    data = writer.read_state(writer.session_state_path("synthetic"))
    module.grant_phase(
        data,
        step,
        {"request_id": "dev-stage", "input_ids": ["policy_source", "azure_read_scope"], "environments": ["dev"]},
    )
    writer.write_state("synthetic", data)
    assert cli.main(["start-step", "synthetic", step, "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["status"] == "in_progress"


def test_verified_policy_entry_requires_an_explicit_consuming_phase(tmp_path: Path, monkeypatch):
    _, writer, _, module, _ = practical_project(tmp_path)
    gate = importlib.import_module("apex_recall.risk_gate")
    monkeypatch.setattr(module, "check_feasibility", lambda *_: "current")
    data = writer.read_state(writer.session_state_path("synthetic"))
    data["decisions"]["policy_evidence_contract"] = "corp-policy-v1"
    for step in ("5", "6"):
        with pytest.raises(ValueError, match="policy-bound phase scope"):
            gate.check_entry("synthetic", data, step, SimpleNamespace())


def test_private_review_digest_and_final_write_watch_exact_scope_evidence(tmp_path: Path, monkeypatch, capsys):
    project, writer, cli, _, _ = practical_project(tmp_path)
    output = capture(cli, monkeypatch, tmp_path, capsys)
    policy = importlib.import_module("apex_recall.policy_source")
    digests = importlib.import_module("apex_recall.input_digest")
    completion = importlib.import_module("apex_recall.commands.complete_step")
    snapshot = Path(output["directory"]) / "subscription-1.json"
    _feasibility_snapshot(tmp_path, snapshot, SUBSCRIPTION)
    snapshot.chmod(0o600)
    reference = f"apex-private-policy://synthetic/{output['scope_ref']}/{snapshot.name}"
    assert policy.resolve_private_reference(reference, tmp_path, project="synthetic") == snapshot
    digest = digests.inputs_digest(tmp_path, [reference])
    (project / "04-governance-constraints.md").write_text("# Governance\nAnonymized summary\n")
    sidecar = project / completion._CHALLENGER_GATE["3_5"][1]
    sidecar.write_text(
        json.dumps({"supporting_inputs": [{"path": reference, "sha256": writer.file_revision(snapshot)}]})
    )
    data = writer.read_state(writer.session_state_path("synthetic"))
    completion.watch_review_inputs(data, "synthetic", "3_5", None)
    assert data.input_revisions[snapshot] == writer.file_revision(snapshot)
    snapshot.write_text(snapshot.read_text() + "\n")
    assert digests.inputs_digest(tmp_path, [reference]) != digest
    with pytest.raises(ValueError, match="changed"):
        writer.write_state("synthetic", data)
    with pytest.raises(ValueError, match="differently scoped"):
        policy.resolve_private_reference(reference, tmp_path, project="other")
    for invalid in (
        reference.replace("/subscription-1.json", "/../scope.json"),
        reference.replace("/synthetic/", "/../"),
        reference.replace(output["scope_ref"], "0" * 32),
    ):
        with pytest.raises(ValueError):
            policy.resolve_private_reference(invalid, tmp_path)


def test_same_request_private_scope_reuse_validates_file_and_preserves_evidence(
    tmp_path: Path, monkeypatch, capsys
):
    _, writer, cli, _, _ = practical_project(tmp_path)
    first = capture(cli, monkeypatch, tmp_path, capsys)
    directory = Path(first["directory"])
    snapshot = directory / "subscription-1.json"
    _feasibility_snapshot(tmp_path, snapshot, SUBSCRIPTION)
    snapshot.chmod(0o600)
    log_before = list(writer.read_state(writer.session_state_path("synthetic")).get("decision_log", []))

    second = capture(cli, monkeypatch, tmp_path, capsys)
    assert second["scope_ref"] == first["scope_ref"]
    assert snapshot.is_file()
    assert writer.read_state(writer.session_state_path("synthetic")).get("decision_log", []) == log_before

    policy = importlib.import_module("apex_recall.policy_source")

    def fail_write(*_args, **_kwargs):
        raise OSError("simulated state write failure")

    with monkeypatch.context() as patch:
        patch.setattr(policy, "write_state", fail_write)
        assert (
            cli.main(
                [
                    "policy-source",
                    "synthetic",
                    "--tenant",
                    TENANT,
                    "--subscription",
                    SUBSCRIPTION,
                    "--authorize-policy-read",
                    *provenance(),
                    "--json",
                ]
            )
            == 1
        )
        capsys.readouterr()
    assert (directory / "scope.json").is_file()
    assert (directory / "04-policy-feasibility.json").is_file()
    assert snapshot.is_file()

    scope_file = directory / "scope.json"
    scope_file.write_text(scope_file.read_text().replace(TENANT, SUBSCRIPTION))
    assert (
        cli.main(
            [
                "policy-source",
                "synthetic",
                "--tenant",
                TENANT,
                "--subscription",
                SUBSCRIPTION,
                "--authorize-policy-read",
                *provenance(),
                "--json",
            ]
        )
        == 1
    )
    assert "changed or differently authorized" in capsys.readouterr().err


def test_same_request_inline_scope_promotion_and_rejection_guards(tmp_path: Path, monkeypatch, capsys):
    _, writer, cli, module, _ = practical_project(tmp_path)
    data = writer.read_state(writer.session_state_path("synthetic"))
    module.record_input(
        data,
        {
            "input_id": "azure_read_scope",
            "value": {
                "tenant_id": TENANT,
                "subscription_id": SUBSCRIPTION,
                "policy_read_scope": "subscription-and-inherited",
            },
            "environments": ["dev"],
            "owner": "platform-owner",
            "request_id": "actual-native-response",
        },
    )
    previous_digest = module.digest(data["decisions"]["material_inputs"]["azure_read_scope"])
    writer.write_state("synthetic", data)

    promoted = capture(cli, monkeypatch, tmp_path, capsys)
    assert Path(promoted["scope_file"]).is_file()
    updated = writer.read_state(writer.session_state_path("synthetic"))
    promoted_entry = [
        entry
        for entry in updated["decision_log"]
        if entry.get("input_id") == "azure_read_scope" and entry.get("supersedes") == previous_digest
    ]
    assert len(promoted_entry) == 1
    assert updated["decisions"]["material_inputs"]["azure_read_scope"]["value"]["scope_ref"] == promoted["scope_ref"]

    # Reject changed subscription, mismatched owner, and mismatched environment under same request_id
    other_sub = "33333333-3333-3333-3333-333333333333"
    for bad_args in (
        ["--tenant", TENANT, "--subscription", other_sub, "--authorize-policy-read", *provenance()],
        [
            "--tenant",
            TENANT,
            "--subscription",
            SUBSCRIPTION,
            "--authorize-policy-read",
            "--owner",
            "other-owner",
            "--request-id",
            "actual-native-response",
            "--environment",
            "dev",
        ],
        [
            "--tenant",
            TENANT,
            "--subscription",
            SUBSCRIPTION,
            "--authorize-policy-read",
            "--owner",
            "platform-owner",
            "--request-id",
            "actual-native-response",
            "--environment",
            "prod",
        ],
    ):
        assert cli.main(["policy-source", "synthetic", *bad_args, "--json"]) == 1
        assert "new actual owner-response provenance" in capsys.readouterr().err


def test_same_request_inline_promotion_rejects_narrower_read_scope(tmp_path: Path, monkeypatch, capsys):
    _, writer, cli, module, _ = practical_project(tmp_path)
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path.parent / f"{tmp_path.name}-private"))
    data = writer.read_state(writer.session_state_path("synthetic"))
    module.record_input(
        data,
        {
            "input_id": "azure_read_scope",
            "value": {
                "tenant_id": TENANT,
                "subscription_id": SUBSCRIPTION,
                "policy_read_scope": "subscription-only",
            },
            "environments": ["dev"],
            "owner": "platform-owner",
            "request_id": "actual-native-response",
        },
    )
    writer.write_state("synthetic", data)
    assert (
        cli.main(
            [
                "policy-source",
                "synthetic",
                "--tenant",
                TENANT,
                "--subscription",
                SUBSCRIPTION,
                "--authorize-policy-read",
                *provenance(),
                "--json",
            ]
        )
        == 1
    )
    assert "new actual owner-response provenance" in capsys.readouterr().err


def test_step_3_5_private_scope_keeps_assessment_projections_private(tmp_path: Path, monkeypatch, capsys):
    project, writer, cli, module, _ = practical_project(tmp_path)
    output = capture(cli, monkeypatch, tmp_path, capsys)
    private_dir = Path(output["directory"])
    public_md = project / "04-governance-constraints.md"
    public_md.write_text("# Governance\nAnonymized public summary only.\n", encoding="utf-8")

    data = writer.read_state(writer.session_state_path("synthetic"))
    module.record_input(
        data,
        {
            "input_id": "requirements_discovery",
            "value": {"subscription_id": SUBSCRIPTION, "tenant_id": TENANT, "resource_group": "rg-private-001"},
            "environments": ["dev"],
            "owner": "user",
            "request_id": "req-step1",
        },
    )
    module.grant_phase(
        data,
        "3_5",
        {
            "request_id": "req-step3_5",
            "input_ids": ["requirements_discovery", "policy_source", "azure_read_scope"],
            "environments": ["dev"],
        },
    )
    binding = module.sync_views("synthetic", data, "3_5")
    writer.write_state("synthetic", data)

    assert binding["private"] is True
    assert binding["path"] == f"apex-private-policy://synthetic/{output['scope_ref']}/assessment-step-3_5.json"
    assert binding["markdown"] == f"apex-private-policy://synthetic/{output['scope_ref']}/assessment-step-3_5.md"
    assert (private_dir / "assessment-step-3_5.json").is_file()
    assert (private_dir / "assessment-step-3_5.md").is_file()
    assert not (project / "assessment-step-3_5.json").exists()
    assert not (project / "_meta" / "assessment-step-3_5.json").exists()
    assert SUBSCRIPTION not in public_md.read_text(encoding="utf-8")
    assert TENANT not in public_md.read_text(encoding="utf-8")

    # check_views and input_digest both resolve and verify the private projections
    reloaded = writer.read_state(writer.session_state_path("synthetic"))
    module.check_views("synthetic", reloaded, "3_5")
    digests = importlib.import_module("apex_recall.input_digest")
    assert len(digests.inputs_digest(tmp_path, [binding["path"], binding["markdown"]])) == 64

    # review-audit start accepts the frozen private projection binding
    req_path = project / "_meta" / "review-request-step3_5.json"
    req_path.parent.mkdir(parents=True, exist_ok=True)
    req_path.write_text(
        json.dumps(
            {
                "request_id": "req-gov-review-1",
                "project_name": "synthetic",
                "step": "3_5",
                "review_depth": "default",
                "artifact_path": "agent-output/synthetic/04-governance-constraints.md",
                "artifact_type": "governance-constraints",
                "review_focus": "governance-reconciliation",
                "pass_number": 1,
                "output_path": "agent-output/synthetic/reviews/challenge-findings-governance-constraints.json",
                "overwrite": False,
                "prior_findings": None,
                "cache_inputs": {"reviewer": "rubber-duck"},
                "supporting_inputs": [
                    {"path": binding["path"], "sha256": writer.file_revision(private_dir / "assessment-step-3_5.json")}
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        module.subprocess,
        "run",
        lambda *_args, **_kwargs: SimpleNamespace(returncode=0, stdout="", stderr=""),
    )
    audit_args = SimpleNamespace(
        step="3_5",
        kind="governance-reconciliation",
        attempt_id="req-gov-review-1",
        attempt_outcome="started",
        review_request=req_path,
        inputs=["agent-output/synthetic/04-governance-constraints.md", binding["path"]],
        retry_of=None,
        closure_of=None,
        review_output=None,
    )
    prepared = module.prepare_cycle("synthetic", reloaded, audit_args)
    assert prepared is not None
    assert prepared["request"]["request_id"] == "req-gov-review-1"

    # Public binding under an active private policy scope fails closed
    tampered = writer.read_state(writer.session_state_path("synthetic"))
    tampered["decisions"]["assessment_views"]["3_5"] = {
        "projection_sha256": binding["projection_sha256"],
        "path": "assessment-step-3_5.json",
        "markdown": "04-governance-constraints.md",
    }
    with pytest.raises(ValueError, match="private assessment projection paths"):
        module.check_views("synthetic", tampered, "3_5")

    # Step 4 (and Step 5) consuming azure_read_scope ALSO exports privately to apex-private-policy://.../assessment-step-4.{json,md}
    snapshot = private_dir / "subscription-1.json"
    _feasibility_snapshot(tmp_path, snapshot, SUBSCRIPTION)
    snapshot.chmod(0o600)
    step4_state = writer.read_state(writer.session_state_path("synthetic"))
    module.bind_feasibility("synthetic", step4_state, Path(output["evidence_path"]))
    module.grant_phase(
        step4_state,
        "4",
        {
            "request_id": "req-step4",
            "input_ids": ["requirements_discovery", "policy_source", "azure_read_scope"],
            "environments": ["dev"],
        },
    )
    binding4 = module.sync_views("synthetic", step4_state, "4")
    writer.write_state("synthetic", step4_state)
    assert binding4["private"] is True
    assert binding4["path"] == f"apex-private-policy://synthetic/{output['scope_ref']}/assessment-step-4.json"
    assert binding4["markdown"] == f"apex-private-policy://synthetic/{output['scope_ref']}/assessment-step-4.md"
    assert (private_dir / "assessment-step-4.json").is_file()
    assert not (project / "_meta" / "assessment-step-4.json").exists()
    module.check_views("synthetic", writer.read_state(writer.session_state_path("synthetic")), "4")

