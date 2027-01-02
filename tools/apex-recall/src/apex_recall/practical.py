"""Scoped decisions and derived views for explicitly adopted practical workflows."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

from .state_writer import (
    _iso_now,
    check_state_revision,
    file_revision,
    project_dir,
    resolve_contract_path,
    resolve_meta_path,
    resolve_plugin_asset,
    resolve_project_file,
    resolve_review_path,
    session_state_path,
    workspace_root_for,
)

CONTRACT = "practical-v1"
# Gate switches that only their own lifecycle commands may write.
PROTECTED_DECISIONS = ("workflow_mode", "workflow_contract", "policy_evidence_contract")
MECHANICAL_REPAIRS = frozenset({"render", "cross-reference", "schema", "count"})
MARKER = "<!-- recall-assessment:"


def digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    ).hexdigest()


def enabled(data: dict) -> bool:
    contract = data.get("decisions", {}).get("workflow_contract")
    if contract not in (None, "", CONTRACT):
        raise ValueError(f"Unsupported workflow contract: {contract}")
    return contract == CONTRACT


def validate_state(data: dict) -> None:
    from .assessment import enabled as assessment_enabled

    if not enabled(data) and not assessment_enabled(data):
        return
    decisions = data["decisions"]
    if decisions.get("policy_evidence_contract") not in (None, "corp-policy-v1"):
        raise ValueError("Unsupported policy evidence contract")
    for key in ("material_inputs", "phase_scopes", "review_cycles", "assessment_views"):
        if not isinstance(decisions.get(key, {}), dict):
            raise ValueError(f"Invalid practical decision map: {key}")
    for key, record in material_inputs(data).items():
        if not isinstance(record, dict) or record.get("input_id") != key or not record.get("recorded_at"):
            raise ValueError("Invalid scoped material input provenance")
        validate_record({name: value for name, value in record.items() if name != "recorded_at"})
        if key == "policy_source" and (
            not isinstance(record["value"], dict) or record["value"].get("kind") not in ("assumed-corp", "tenant")
        ):
            raise ValueError("Policy source must explicitly identify Corp assumptions or tenant evidence")
    for step, scope in decisions.get("phase_scopes", {}).items():
        if step not in ("1", "2", "3", "3_5", "4", "5", "6", "7") or not isinstance(scope, dict):
            raise ValueError("Invalid phase scope")
        if set(scope) != {"request_id", "input_ids", "environments"} or not scope["request_id"]:
            raise ValueError("Phase scope lacks approval provenance or consumed inputs")
        if (
            not isinstance(scope["input_ids"], list)
            or not scope["input_ids"]
            or not isinstance(scope["environments"], list)
            or not scope["environments"]
        ):
            raise ValueError("Phase scope requires consumed inputs and environments")
        for key in scope["input_ids"]:
            if key not in material_inputs(data) or not set(scope["environments"]) <= set(
                material_inputs(data)[key]["environments"]
            ):
                raise ValueError("Phase exceeds captured input scope")
    for cycle in decisions.get("review_cycles", {}).values():
        if (
            not isinstance(cycle, dict)
            or type(cycle.get("calls")) is not int
            or type(cycle.get("max_calls")) is not int
            or not 0 <= cycle["calls"] <= cycle["max_calls"]
            or (
                "publication_retries" in cycle
                and (type(cycle["publication_retries"]) is not int or not 0 <= cycle["publication_retries"] <= 1)
            )
            or not all(
                cycle.get(key) for key in ("step", "artifact", "lens", "initial_id", "projection", "canonical_path")
            )
        ):
            raise ValueError("Invalid consumed review cycle")
        if "current_path" in cycle and (
            Path(cycle["current_path"]).name != cycle["current_path"] or not cycle["current_path"].endswith(".json")
        ):
            raise ValueError("Current review path must be project-local JSON")
        if "current_pass_number" in cycle and (
            type(cycle["current_pass_number"]) is not int or cycle["current_pass_number"] < 1
        ):
            raise ValueError("Current review pass number must be a positive integer")
        if "current_request_id" in cycle and (
            not isinstance(cycle["current_request_id"], str) or not cycle["current_request_id"].strip()
        ):
            raise ValueError("Current review request identity must be a nonempty string")


def material_inputs(data: dict) -> dict:
    return data.get("decisions", {}).get("material_inputs", {})


def validate_record(record: dict) -> None:
    required = {"input_id", "value", "environments", "owner", "request_id"}
    if not isinstance(record, dict) or set(record) != required:
        raise ValueError(f"Material input requires exactly {sorted(required)}")
    if not all(isinstance(record[key], str) and record[key].strip() for key in ("input_id", "owner", "request_id")):
        raise ValueError("Material input identity, owner and actual request provenance are required")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", record["input_id"]):
        raise ValueError("Invalid material input ID")
    if (
        not isinstance(record["environments"], list)
        or not record["environments"]
        or any(env not in ("dev", "test", "staging", "prod", "sandbox") for env in record["environments"])
    ):
        raise ValueError("Material input requires explicit supported environments")
    if len(set(record["environments"])) != len(record["environments"]):
        raise ValueError("Duplicate material-input environment")
    json.dumps(record["value"], allow_nan=False)
    if record["value"] is None or isinstance(record["value"], str) and not record["value"].strip():
        raise ValueError("A captured value is required; false and zero are valid answers")


def record_input(data: dict, record: dict) -> None:
    if not enabled(data):
        raise ValueError("Explicit practical workflow adoption is required")
    validate_record(record)
    decisions = data.setdefault("decisions", {})
    inputs = decisions.setdefault("material_inputs", {})
    previous = inputs.get(record["input_id"])
    if previous and all(previous.get(key) == value for key, value in record.items()):
        return
    if previous and previous["request_id"] == record["request_id"]:
        raise ValueError("Changed material input requires new actual owner-response provenance")
    current = {**json.loads(json.dumps(record)), "recorded_at": _iso_now()}
    inputs[record["input_id"]] = current
    data.setdefault("decision_log", []).append(
        {
            "decision": "Record scoped material input",
            "input_id": record["input_id"],
            "record": current,
            "supersedes": digest(previous) if previous else None,
            "timestamp": current["recorded_at"],
        }
    )


def grant_phase(data: dict, step: str, scope: dict) -> None:
    if not enabled(data):
        raise ValueError("Explicit practical workflow adoption is required")
    if not isinstance(scope, dict) or set(scope) != {"request_id", "input_ids", "environments"}:
        raise ValueError("Phase scope requires request_id, input_ids and environments")
    if not isinstance(scope["request_id"], str) or not scope["request_id"].strip():
        raise ValueError("Actual owner approval request provenance is required")
    if (
        not isinstance(scope["input_ids"], list)
        or not scope["input_ids"]
        or not all(isinstance(key, str) and key for key in scope["input_ids"])
    ):
        raise ValueError("Phase scope must name its consumed material inputs")
    if len(set(scope["input_ids"])) != len(scope["input_ids"]):
        raise ValueError("Duplicate phase input")
    if (
        not isinstance(scope["environments"], list)
        or not scope["environments"]
        or any(env not in ("dev", "test", "staging", "prod", "sandbox") for env in scope["environments"])
    ):
        raise ValueError("Explicit phase environments required")
    inputs = material_inputs(data)
    for key in scope["input_ids"]:
        if key not in inputs or not set(scope["environments"]) <= set(inputs[key]["environments"]):
            raise ValueError("Phase scope exceeds captured material input scope")
    existing = data.setdefault("decisions", {}).setdefault("phase_scopes", {}).get(step)
    if existing and existing != scope:
        if existing["request_id"] == scope["request_id"]:
            same_envs = set(scope["environments"]) <= set(existing["environments"])
            added = set(scope["input_ids"]) - set(existing["input_ids"])
            removed = set(existing["input_ids"]) - set(scope["input_ids"])
            binding_same_approval_policy_inputs = (
                same_envs
                and not removed
                and bool(added)
                and added <= {"policy_source", "azure_read_scope"}
                and all(inputs[key]["request_id"] == scope["request_id"] for key in added)
            )
            if not binding_same_approval_policy_inputs:
                raise ValueError("Scope expansion requires new owner approval provenance")
        data.setdefault("decision_log", []).append(
            {
                "decision": "Explicit phase scope revision without resetting review history",
                "step": step,
                "before": existing,
                "after": scope,
                "timestamp": _iso_now(),
            }
        )
    data["decisions"]["phase_scopes"][step] = json.loads(json.dumps(scope))


def projection(data: dict, step: str) -> dict:
    scope = data.get("decisions", {}).get("phase_scopes", {}).get(step)
    if not enabled(data) or not scope:
        raise ValueError("Explicit phase scope is required")
    inputs = material_inputs(data)
    if any(key not in inputs for key in scope["input_ids"]):
        raise ValueError("Consumed material input is missing")
    return json.loads(
        json.dumps(
            {
                "contract": CONTRACT,
                "step": step,
                "scope": scope,
                "inputs": {key: inputs[key] for key in sorted(scope["input_ids"])},
            }
        )
    )


def assessment_text(view: dict) -> str:
    rows = [f"{MARKER}{view['step']} -->", f"Decision projection: `{digest(view)}`", ""]
    for key, record in view["inputs"].items():
        rows.append(
            f"- {key}: {json.dumps(record['value'], ensure_ascii=True)}; environments={','.join(record['environments'])}; owner={record['owner']}; request={record['request_id']}"
        )
    rows.append("<!-- /recall-assessment -->")
    return "\n".join(rows)


def decision_sidecar(view: dict) -> dict:
    return {
        "decisions": [
            {
                "issue_id": key,
                "action": record["value"]["action"],
                "note": record["value"].get("note", ""),
                "request_id": record["request_id"],
            }
            for key, record in view["inputs"].items()
            if isinstance(record["value"], dict) and record["value"].get("action") in ("accept", "reject", "defer")
        ],
        "projection_sha256": digest(view),
    }


def assert_routine(before: dict, after: dict, repair: str) -> None:
    if repair not in MECHANICAL_REPAIRS or before != after:
        raise ValueError("Material/unknown change cannot be published as a routine repair")


def pending_questions(data: dict, step: str, candidates: list[dict]) -> list[dict]:
    """Remove granted mechanical work and answered inputs, never a stage approval."""
    current = projection(data, step)
    questions = []
    for item in candidates:
        kind = item.get("kind")
        if kind == "routine":
            assert_routine(current, item.get("protected_after"), item.get("repair"))
        elif kind == "stage_approval":
            questions.append(item)
        elif kind == "material":
            if item.get("input_id") not in material_inputs(data):
                questions.append(item)
        else:
            raise ValueError("Question needs an explicit material, stage-approval or eligible routine purpose")
    return questions


def _private_assessment_scope(project: str, data: dict, step: str) -> tuple[str | None, Path | None]:
    """Return ``(scope_ref, private_dir)`` when a step's phase scope consumes private policy scope."""
    phase_inputs = set(data.get("decisions", {}).get("phase_scopes", {}).get(step, {}).get("input_ids", []))
    if step != "3_5" and "azure_read_scope" not in phase_inputs:
        return None, None
    if material_inputs(data).get("policy_source", {}).get("value", {}).get("kind") == "assumed-corp":
        return None, None
    scope_val = material_inputs(data).get("azure_read_scope", {}).get("value", {})
    if isinstance(scope_val, dict) and isinstance(scope_val.get("scope_ref"), str):
        from .policy_source import private_scope

        _, private_dir = private_scope(project, data)
        return scope_val["scope_ref"], private_dir
    return None, None


def sync_views(project: str, data: dict, step: str) -> dict:
    """Generate consumed-decision JSON and a Markdown block; no state file is directly edited."""
    view = projection(data, step)
    directory = project_dir(project)
    private_ref, private_dir = _private_assessment_scope(project, data, step)
    if private_dir is not None:
        target = private_dir / f"assessment-step-{step}.json"
        markdown = private_dir / f"assessment-step-{step}.md"
    else:
        target = resolve_meta_path(directory, f"assessment-step-{step}.json")
        markdown = (
            directory / "04-governance-constraints.md"
            if step == "3_5"
            else resolve_meta_path(directory, f"assessment-step-{step}.md")
        )
    text = assessment_text(view)
    existing = markdown.read_text(encoding="utf-8") if markdown.exists() else ""
    pattern = rf"<!-- recall-assessment:{re.escape(step)} -->[\s\S]*?<!-- /recall-assessment -->"
    rendered = (
        re.sub(pattern, lambda _: text, existing)
        if re.search(pattern, existing)
        else (existing.rstrip() + "\n\n" + text + "\n" if existing.strip() else text + "\n")
    )
    outputs = [(target, json.dumps(view, indent=2, ensure_ascii=True) + "\n"), (markdown, rendered)]
    governance = resolve_contract_path(directory, "04-governance-constraints.json")
    if step == "3_5" and governance.exists():
        # Preserve immutable private-store discovery envelopes (whose SHA-256 may be frozen by Step 2 reviews);
        # embed project_assessment only in repo-local governance JSON files.
        is_private_store = not governance.resolve().is_relative_to(directory.resolve())
        if not is_private_store:
            envelope = json.loads(governance.read_text(encoding="utf-8"))
            envelope["project_assessment"] = view
            outputs.append((governance, json.dumps(envelope, indent=2, ensure_ascii=True) + "\n"))
        decisions_path = resolve_review_path(directory, "challenge-findings-governance-constraints-decisions.json")
        if decisions_path.exists() and "projection_sha256" not in json.loads(
            decisions_path.read_text(encoding="utf-8")
        ):
            raise ValueError("Preserve legacy decision history; explicit owner migration of this view is required")
        outputs.append(
            (
                decisions_path,
                json.dumps(decision_sidecar(view), indent=2) + "\n",
            )
        )
    for file, _ in outputs:
        if file.is_symlink():
            raise ValueError("Assessment views cannot be symlinks")
        data.input_revisions[file] = file_revision(file)
    check_state_revision(data, session_state_path(project))
    for file, contents in outputs:
        file.parent.mkdir(parents=True, exist_ok=True)
        scratch = file.with_suffix(file.suffix + ".recall-scratch")
        is_private_file = private_dir is not None and file.parent == private_dir
        if is_private_file:
            with open(
                scratch, "x", encoding="utf-8", opener=lambda name, flags: os.open(name, flags, 0o600)
            ) as stream:
                stream.write(contents)
        else:
            with scratch.open("x", encoding="utf-8") as stream:
                stream.write(contents)
            if file.exists():
                scratch.chmod(stat.S_IMODE(file.stat().st_mode))
        scratch.replace(file)
        data.input_revisions[file] = file_revision(file)
    if private_ref is not None:
        # Remove any stale project-local assessment exports when transitioning a non-completed step to private storage
        for stale_local in (
            resolve_meta_path(directory, f"assessment-step-{step}.json"),
            resolve_meta_path(directory, f"assessment-step-{step}.md"),
        ):
            if stale_local.is_file() and not stale_local.is_symlink():
                stale_local.unlink(missing_ok=True)
        binding = {
            "projection_sha256": digest(view),
            "path": f"apex-private-policy://{project}/{private_ref}/{target.name}",
            "markdown": f"apex-private-policy://{project}/{private_ref}/{markdown.name}",
            "private": True,
        }
    else:
        binding = {"projection_sha256": digest(view), "path": target.name, "markdown": markdown.name}
    data["decisions"].setdefault("assessment_views", {})[step] = binding
    return binding


def check_policy_phase_scope(data: dict, step: str, *, required: bool = False) -> None:
    if not data.get("decisions", {}).get("policy_evidence_contract"):
        return
    phase = data["decisions"].get("phase_scopes", {}).get(step)
    if not phase:
        if required:
            raise ValueError("A policy-bound phase scope is required before CodeGen or deployment")
        return
    inputs = material_inputs(data)
    expected = {"policy_source"} & inputs.keys()
    if required or inputs.get("policy_source", {}).get("value", {}).get("kind") != "assumed-corp":
        expected |= {"azure_read_scope"} if required else {"azure_read_scope"} & inputs.keys()
    if not expected <= set(phase["input_ids"]) or not expected <= inputs.keys():
        raise ValueError("Phase scope must consume the current policy source/read inputs and their environments")
    environments = phase.get("environments")
    if not isinstance(environments, list) or not environments:
        raise ValueError("Policy-bound phase scope requires explicit environments")
    if any(not set(environments) <= set(inputs[key]["environments"]) for key in expected):
        raise ValueError("Phase environments exceed the authorized policy source/read scope")


def check_views(project: str, data: dict, step: str) -> None:
    if not enabled(data):
        return
    view = projection(data, step)
    binding = data["decisions"].get("assessment_views", {}).get(step)
    if not binding or binding["projection_sha256"] != digest(view):
        raise ValueError("Assessment views are missing or stale against consumed decisions")
    private_ref, _ = _private_assessment_scope(project, data, step)
    uses_private = bool(
        binding.get("private")
        or str(binding.get("path", "")).startswith("apex-private-policy://")
        or str(binding.get("markdown", "")).startswith("apex-private-policy://")
    )
    directory = project_dir(project)
    step_completed = data.get("steps", {}).get(step, {}).get("status") == "complete"
    if private_ref is not None and (uses_private or step == "3_5" or not step_completed):
        if not uses_private:
            raise ValueError("Private policy scope requires private assessment projection paths")
        from .policy_source import resolve_private_reference

        target = resolve_private_reference(binding["path"], project=project, data=data)
        markdown = resolve_private_reference(binding["markdown"], project=project, data=data)
        if target.name != f"assessment-step-{step}.json" or markdown.name != f"assessment-step-{step}.md":
            raise ValueError("Private assessment bindings must use their canonical filenames")
    else:
        if uses_private:
            raise ValueError("Private assessment bindings require an active private policy scope")
        expected_markdown = "04-governance-constraints.md" if step == "3_5" else f"assessment-step-{step}.md"
        if (
            Path(binding["path"]).name != f"assessment-step-{step}.json"
            or Path(binding["markdown"]).name != expected_markdown
        ):
            raise ValueError("Assessment bindings must use their project-local canonical paths")
        target = resolve_project_file(directory, binding["path"])
        markdown = resolve_project_file(directory, binding["markdown"])
    for file in (target, markdown):
        if file.is_symlink():
            raise ValueError("Assessment view cannot be a symlink")
        data.input_revisions[file] = file_revision(file)
    if json.loads(target.read_text(encoding="utf-8")) != view or assessment_text(view) not in markdown.read_text(
        encoding="utf-8"
    ):
        raise ValueError("Assessment views are inconsistent; regenerate within authorized scope")
    governance = resolve_contract_path(directory, "04-governance-constraints.json")
    if step == "3_5" and governance.exists():
        is_private_store = not governance.resolve().is_relative_to(directory.resolve())
        if not is_private_store:
            data.input_revisions[governance] = file_revision(governance)
            if json.loads(governance.read_text(encoding="utf-8")).get("project_assessment") != view:
                raise ValueError("Canonical Governance JSON assessment is inconsistent")
        decisions_path = resolve_review_path(directory, "challenge-findings-governance-constraints-decisions.json")
        data.input_revisions[decisions_path] = file_revision(decisions_path)
        if not decisions_path.is_file() or json.loads(decisions_path.read_text(encoding="utf-8")) != decision_sidecar(
            view
        ):
            raise ValueError("Derived decision sidecar is stale")
    check_state_revision(data, session_state_path(project))
    scope = view["scope"]["environments"]
    if data["decisions"].get("policy_evidence_contract") and step in ("2", "3_5", "4", "5", "6"):
        check_policy_phase_scope(data, step)
    readiness = action_readiness(
        data, {"4": "plan-complete", "5": "code-complete", "6": "deploy"}.get(step, f"step-{step}-complete"), scope
    )
    if readiness["status"] == "blocked":
        raise ValueError(f"Scoped readiness blocked: {readiness['holds']}")
    if step == "2":
        assessment_only = data.get("decisions", {}).get("assessment_exit") == "assessment_only"
        if not assessment_only:
            status = check_feasibility(project, data)
            if data["decisions"].get("policy_evidence_contract") and status == "provisional_no_authorized_target":
                raise ValueError(
                    "Select current tenant evidence or explicitly accept Corp assumptions before Architecture"
                )
        if data.get("decisions", {}).get("assessment_cost_status") == "not_assessed":
            if not assessment_only:
                raise ValueError("Unpriced assessment cannot authorize implementation continuation")
            check_unpriced_assessment(project, data)
    elif step in ("4", "5", "6") and data.get("decisions", {}).get("assessment_exit") == "assessment_only":
        raise ValueError("Assessment-only exit does not authorize implementation continuation")
    elif (
        step in ("4", "5", "6")
        and data["decisions"].get("policy_evidence_contract")
        and check_feasibility(project, data) != "current"
    ):
        raise ValueError("Tenant-verified policy evidence is required before implementation completion")


def check_unpriced_assessment(project: str, data: dict) -> None:
    directory = project_dir(project)
    status_path = resolve_contract_path(directory, "02-assessment-cost-status.json")
    if status_path.is_symlink() or not status_path.is_file():
        raise ValueError("Unpriced assessment requires a project-local cost-status artifact")
    data.input_revisions[status_path] = file_revision(status_path)
    status = json.loads(status_path.read_text(encoding="utf-8"))
    if (
        not isinstance(status, dict)
        or set(status) != {"status", "reason", "evidence"}
        or status["status"] != "NOT_ASSESSED"
        or not isinstance(status["reason"], str)
        or not status["reason"].strip()
        or not isinstance(status["evidence"], list)
        or not status["evidence"]
        or any(not isinstance(item, str) or not item.strip() for item in status["evidence"])
    ):
        raise ValueError("Cost-status artifact requires NOT_ASSESSED, a reason and nonempty evidence locators")
    estimate = resolve_contract_path(directory, "02-cost-estimate.json")
    data.input_revisions[estimate] = file_revision(estimate)
    if estimate.exists():
        raise ValueError("Unpriced assessment cannot hide a pricing result; preserve prior attempts in _meta/")
    report = directory / "03-des-cost-estimate.md"
    if not report.is_file():
        raise ValueError("Unpriced assessment requires the gap-only cost report and its independent review")
    data.input_revisions[report] = file_revision(report)


def adoption_report(data: dict) -> dict:
    return {
        "contract": CONTRACT,
        "already_adopted": enabled(data),
        "preserve_steps": data.get("steps", {}),
        "preserve_attempts": len(data.get("review_attempts", [])),
        "cycle_attribution_gaps": sorted(
            {
                item["id"]
                for item in data.get("review_attempts", [])
                if item["kind"] in ("invocation", "empty-output-retry", "publication-retry")
                and not item.get("cycle_id")
            }
        ),
        "legacy_decisions_require_explicit_records": sorted(
            key
            for key in data.get("decisions", {})
            if key not in ("workflow_contract", "material_inputs", "phase_scopes")
        ),
        "permission_granted": False,
        "review_allowance_reset": False,
    }


def legacy_cycle_identity(request: dict) -> str:
    return digest({key: request[key] for key in ("step", "artifact_path", "review_focus", "pass_number")})


def cycle_identity(request: dict) -> str:
    return digest({key: request[key] for key in ("step", "artifact_path", "review_focus")})


def resolve_cycle_key(
    cycles: dict,
    request: dict,
    *,
    history: list[dict] | None = None,
    attempt_id: str | None = None,
    parent_id: str | None = None,
) -> str:
    new_key = cycle_identity(request)
    if new_key in cycles:
        return new_key
    legacy_key = legacy_cycle_identity(request)
    if legacy_key in cycles:
        return legacy_key
    # Fall back to an existing legacy-hashed cycle for the same (step, artifact, lens)
    # so follow-up passes / closures preserve the original cycle budget and provenance.
    matching_keys = [
        key
        for key, cycle in cycles.items()
        if isinstance(cycle, dict)
        and cycle.get("step") == request.get("step")
        and cycle.get("artifact") == request.get("artifact_path")
        and cycle.get("lens") == request.get("review_focus")
    ]
    if len(matching_keys) == 1:
        return matching_keys[0]
    if len(matching_keys) > 1:
        if parent_id:
            by_parent = [key for key in matching_keys if cycles[key].get("initial_id") == parent_id]
            if len(by_parent) == 1:
                return by_parent[0]
        if attempt_id and history:
            prior_cycle_ids = {
                item.get("cycle_id")
                for item in history
                if item.get("id") == attempt_id and item.get("cycle_id") in matching_keys
            }
            if len(prior_cycle_ids) == 1:
                return next(iter(prior_cycle_ids))
        raise ValueError("Ambiguous current review cycle")
    return new_key


def extend_cycle(data: dict, extension: dict) -> None:
    from .assessment import enabled as assessment_enabled

    if (
        not (enabled(data) or assessment_enabled(data))
        or not isinstance(extension, dict)
        or set(extension) != {"cycle_id", "max_calls", "request_id", "projection_sha256"}
    ):
        raise ValueError(
            "Explicit extension requires cycle_id, max_calls, current projection_sha256 and actual approval request_id"
        )
    cycle = data.get("decisions", {}).get("review_cycles", {}).get(extension["cycle_id"])
    if not cycle or type(extension["max_calls"]) is not int or extension["max_calls"] <= cycle.get("max_calls", 2):
        raise ValueError("Extension must explicitly increase an existing cycle's bound")
    if not isinstance(extension["request_id"], str) or not extension["request_id"].strip():
        raise ValueError("Owner extension approval provenance required")
    snapshot = (
        data["assessment_run"]["scope_digest"] if assessment_enabled(data) else digest(projection(data, cycle["step"]))
    )
    if extension["projection_sha256"] != snapshot:
        raise ValueError("Extension scope does not match current consumed decisions")
    cycle["max_calls"] = extension["max_calls"]
    cycle["projection"] = extension["projection_sha256"]
    data.setdefault("decision_log", []).append(
        {
            "decision": "Explicit bounded review extension",
            **extension,
            "consumed": cycle["calls"],
            "timestamp": _iso_now(),
        }
    )


def prepare_cycle(project: str, data: dict, args: object) -> dict | None:
    from .assessment import check_frozen, review_key
    from .assessment import enabled as assessment_enabled

    assessing = assessment_enabled(data)
    request_path = getattr(args, "review_request", None)
    if not enabled(data) and not assessing:
        if request_path:
            raise ValueError("Review-cycle request requires explicit workflow adoption")
        return None
    if getattr(args, "attempt_kind", None) == "repair":
        return None
    if request_path is None:
        raise ValueError("Practical review attempts require the exact --review-request")
    request = json.loads(request_path.read_text(encoding="utf-8"))
    step = str(args.step)
    if assessing:
        if data["assessment_run"]["phase"] != "review":
            raise ValueError("Assessment reviewer dispatch requires the graph review phase")
        check_frozen(project, data)
    else:
        check_views(project, data, step)
    if request.get("project_name") != project or request.get("step") != step:
        raise ValueError("Review request project/step differs from attempt scope")
    if getattr(args, "attempt_id", None) not in (None, request.get("request_id")):
        raise ValueError("Review request identity differs from attempt")
    args.attempt_id = request["request_id"]
    if getattr(args, "input_digest", None) is None and not getattr(args, "attempt_input", None):
        args.attempt_input = [
            request["artifact_path"],
            *[item["path"] for item in request.get("supporting_inputs", [])],
        ]
    history = data.get("review_attempts", [])
    previous = [item for item in history if item["id"] == args.attempt_id]
    cycles = data.setdefault("decisions", {}).setdefault("review_cycles", {})
    parent_ref = getattr(args, "closure_of", None) or getattr(args, "retry_of", None)
    key = (
        review_key(data, request)
        if assessing
        else resolve_cycle_key(cycles, request, history=history, attempt_id=args.attempt_id, parent_id=parent_ref)
    )
    cycle = cycles.get(key)
    if args.attempt_outcome == "started" and not previous:
        binding = data["decisions"].get("assessment_views", {}).get(step)
        pdir = project_dir(project)
        if assessing:
            snapshot = data["assessment_run"]["scope_digest"]
            supporting = {item["path"]: item["sha256"] for item in request.get("supporting_inputs", [])}
            for relative, sha in data["assessment_run"]["frozen_inputs"].items():
                expected = f"agent-output/{project}/{relative}"
                if expected != request["artifact_path"] and supporting.get(expected) != sha:
                    raise ValueError("Assessment review request must freeze every supporting bundle input")
            linked = data["assessment_run"].get("review_links", {}).get(request["review_focus"])
            if linked:
                if cycle["projection"] not in (linked["original_projection"], snapshot):
                    raise ValueError("Aliased review scope requires explicit bounded owner reconciliation")
                snapshot = cycle["projection"]
        else:
            if binding.get("private") or str(binding["path"]).startswith("apex-private-policy://"):
                from .policy_source import resolve_private_reference

                binding_file = resolve_private_reference(binding["path"], project=project, data=data)
                expected_paths = {binding["path"]}
            else:
                binding_file = resolve_project_file(pdir, binding["path"])
                binding_name = Path(binding["path"]).name
                expected_paths = {
                    f"agent-output/{project}/{binding['path']}",
                    f"agent-output/{project}/{binding_name}",
                    f"agent-output/{project}/_meta/{binding_name}",
                }
            if not any(
                item.get("path") in expected_paths and item.get("sha256") == file_revision(binding_file)
                for item in request.get("supporting_inputs", [])
            ):
                raise ValueError("Review request must freeze the consumed decision projection")
            snapshot = digest(projection(data, step))
        root = workspace_root_for()
        result = subprocess.run(
            [
                "node",
                str(resolve_plugin_asset("tools/scripts/record-review.mjs", root).resolve()),
                "--preflight",
                "--request",
                str(request_path.resolve()),
            ],
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            raise ValueError(f"Review preflight failed: {result.stderr.strip()}")
        if getattr(args, "attempt_kind", None) == "publication-retry":
            if not cycle:
                raise ValueError("Publication retry requires an existing review cycle")
            if cycle["projection"] != snapshot:
                raise ValueError("Material scope changed; owner-led cycle revision required, not an allowance reset")
            if cycle.get("publication_retries", 0) >= 1:
                raise ValueError("Publication retry allowance exhausted for this cycle")
            if getattr(args, "closure_of", None) is not None:
                raise ValueError("Publication retry cannot combine --closure-of with --retry-of")
            target_id = getattr(args, "retry_of", None)
            prior = [item for item in history if item["id"] == target_id]
            if (
                not target_id
                or not prior
                or prior[-1].get("cycle_id") != key
                or prior[-1]["kind"] != "invocation"
                or prior[-1]["outcome"] != "completed"
                or prior[-1].get("review_output") != "nonempty"
            ):
                raise ValueError("Publication retry requires a completed nonempty invocation in the same cycle")
            from .input_digest import inputs_digest

            live_digest = inputs_digest(
                root,
                [
                    request["artifact_path"],
                    *(item["path"] for item in request.get("supporting_inputs", [])),
                ],
            )
            if live_digest != prior[-1]["input_digest"]:
                raise ValueError("Publication retry requires unchanged reviewed and supporting input bytes on disk")
            prior_output_rel = prior[-1].get("output_path")
            if prior_output_rel:
                prior_target = root / prior_output_rel
                if (
                    prior_target.is_file()
                    or resolve_review_path(project, prior_target.name).is_file()
                    or cycle.get("current_path") == prior_target.name
                ):
                    raise ValueError(
                        "Publication retry is forbidden when the referenced invocation already published findings"
                    )
            for candidate_dir in (pdir, pdir / "reviews"):
                if not candidate_dir.is_dir():
                    continue
                for candidate_file in candidate_dir.glob("*.json"):
                    try:
                        parsed_doc = json.loads(candidate_file.read_text(encoding="utf-8"))
                    except OSError, json.JSONDecodeError:
                        continue
                    if (
                        isinstance(parsed_doc, dict)
                        and parsed_doc.get("review_execution", {}).get("request_id") == target_id
                    ):
                        raise ValueError(
                            "Publication retry is forbidden when the referenced invocation already has a published receipt"
                        )
            target_output = root / request["output_path"]
            if target_output.is_file() or cycle.get("current_path") == target_output.name:
                raise ValueError("Publication retry is forbidden when the target review output is already published")
            cycle["publication_retries"] = cycle.get("publication_retries", 0) + 1
            return {"key": key, "request": request}
        if cycle:
            if cycle["projection"] != snapshot:
                raise ValueError("Material scope changed; owner-led cycle revision required, not an allowance reset")
            if cycle["calls"] >= cycle.get("max_calls", 2):
                raise ValueError("Review cycle exhausted; explicit bounded extension required")
            parent = getattr(args, "closure_of", None) or getattr(args, "retry_of", None)
            if parent != cycle["initial_id"]:
                raise ValueError("Closure/retry must name its original cycle attempt")
            prior = [item for item in history if item["id"] == parent]
            if not prior or prior[-1]["outcome"] not in ("completed", "failed"):
                raise ValueError("Original attempt is unfinished or unknown")
            canonical_published = (
                (root / cycle["canonical_path"]).is_file()
                or resolve_review_path(project, Path(cycle["canonical_path"]).name).is_file()
                or bool(cycle.get("current_path"))
            )
            if (
                getattr(args, "closure_of", None)
                and canonical_published
                and not isinstance(request.get("prior_findings"), list)
            ):
                raise ValueError("Closure requires prior findings, not an inferred approval")
        else:
            if any(
                item["step"] == step
                and item["kind"] in ("invocation", "empty-output-retry", "publication-retry")
                and not item.get("cycle_id")
                for item in history
            ):
                raise ValueError(
                    "Legacy consumed attempts have no cycle attribution; explicit owner reconciliation required"
                )
            if getattr(args, "closure_of", None) or getattr(args, "retry_of", None):
                raise ValueError("Initial cycle attempt is missing")
            cycle = {
                "step": step,
                "artifact": request["artifact_path"],
                "lens": request["review_focus"],
                "pass_number": request["pass_number"],
                "canonical_path": request["output_path"],
                "initial_id": args.attempt_id,
                "projection": snapshot,
                "calls": 0,
                "max_calls": 2,
            }
            cycles[key] = cycle
        cycle["calls"] += 1
    elif not cycle:
        raise ValueError("Review cycle start is missing")
    return {"key": key, "request": request}


def select_cycle_result(project: str, data: dict, args: object, prepared: dict | None) -> None:
    result_path = getattr(args, "review_result", None)
    if result_path is None:
        return
    if not prepared or args.attempt_outcome != "completed":
        raise ValueError("Only a completed attributed practical invocation can select a result")
    root = workspace_root_for()
    target = result_path.resolve()
    directory = project_dir(project).resolve()
    if result_path.is_symlink() or target.parent not in (directory, directory / "reviews") or target.suffix != ".json":
        raise ValueError("Review result must be a regular project JSON file")
    document = json.loads(target.read_text(encoding="utf-8"))
    request = prepared["request"]
    if (
        target != (root / request["output_path"]).resolve()
        or document.get("review_execution", {}).get("request_id") != args.attempt_id
        or document.get("challenged_artifact") != request["artifact_path"]
        or document.get("review_focus") != request["review_focus"]
        or document.get("pass_number") != request["pass_number"]
    ):
        raise ValueError("Review result identity/lens differs from its recorded attempt")
    validation = subprocess.run(
        [
            "node",
            str(resolve_plugin_asset("tools/scripts/validate-challenger-findings.mjs", root).resolve()),
            "--path",
            str(target),
            "--verify-cache",
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if validation.returncode:
        raise ValueError(f"Current review result invalid: {validation.stdout} {validation.stderr}")
    data.input_revisions[target] = file_revision(target)
    cycle = data["decisions"]["review_cycles"][prepared["key"]]
    cycle["current_path"] = target.name
    cycle["current_artifact"] = request["artifact_path"]
    cycle["current_pass_number"] = request["pass_number"]
    cycle["current_request_id"] = args.attempt_id


def _has_completed_cycle_attempt(history: list[dict], cycle_id: str, request_id: str | None = None) -> bool:
    for item in history:
        if (
            isinstance(item, dict)
            and item.get("cycle_id") == cycle_id
            and item.get("kind") in ("invocation", "empty-output-retry", "publication-retry")
            and item.get("outcome") == "completed"
            and (
                item.get("review_output") == "nonempty"
                or (
                    "review_output" not in item
                    and bool(item.get("output_path"))
                    and request_id is not None
                    and item.get("id") == request_id
                )
            )
            and (request_id is None or item.get("id") == request_id)
        ):
            return True
    return False


def _select_unique_cycle(
    matches: list[tuple[str, dict]], history: list[dict]
) -> tuple[str, dict]:
    if len(matches) == 1:
        return matches[0]
    # Legacy split-cycle compatibility: allow resolution ONLY when all matched cycles
    # share the exact same (step, artifact, lens, canonical_path), have distinct positive
    # pass numbers, and exactly one cycle holds a completed attributed current_path at the
    # highest pass number (preventing fallback to stale/abandoned passes).
    identities = {
        (c.get("step"), c.get("artifact"), c.get("lens"), c.get("canonical_path"))
        for _, c in matches
    }
    pass_numbers = [c.get("pass_number") for _, c in matches]
    if (
        len(identities) != 1
        or any(type(p) is not int or p < 1 for p in pass_numbers)
        or len(set(pass_numbers)) != len(pass_numbers)
    ):
        raise ValueError("Ambiguous current review cycle")
    selected = [(cid, c) for cid, c in matches if c.get("current_path")]
    if len(selected) != 1:
        raise ValueError("Ambiguous current review cycle")
    chosen_id, chosen_cycle = selected[0]
    if chosen_cycle.get("pass_number") != max(pass_numbers):
        raise ValueError("Ambiguous current review cycle")
    if not _has_completed_cycle_attempt(history, chosen_id, chosen_cycle.get("current_request_id")):
        raise ValueError("Ambiguous current review cycle")
    return chosen_id, chosen_cycle


def cycle_paths(data: dict, step: str, gates: list[tuple[str, str]]) -> list[tuple[str, str]]:
    if not enabled(data):
        return gates
    cycles = data.get("decisions", {}).get("review_cycles", {})
    history = data.get("review_attempts", [])
    result = []
    for artifact, sidecar in gates:
        matches = [
            (cid, cycle)
            for cid, cycle in cycles.items()
            if cycle["step"] == step and Path(cycle["canonical_path"]).name == sidecar
        ]
        if matches:
            _, chosen = _select_unique_cycle(matches, history)
            result.append((artifact, chosen.get("current_path", sidecar)))
        else:
            result.append((artifact, sidecar))
    return result


def action_readiness(data: dict, action: str, environments: list[str]) -> dict:
    inputs = material_inputs(data)
    released: dict[str, set[str]] = {}
    for record in inputs.values():
        value = record["value"]
        if not isinstance(value, dict) or "releases_hold" not in value:
            continue
        target_hold = value.get("releases_hold")
        actions = value.get("released_actions")
        if (
            not isinstance(target_hold, str)
            or not target_hold.strip()
            or not isinstance(actions, list)
            or not actions
            or not all(isinstance(item, str) and item for item in actions)
        ):
            raise ValueError("A scoped hold release requires releases_hold and released_actions")
        if set(environments) <= set(record["environments"]):
            released.setdefault(target_hold, set()).update(actions)
    holds = []
    for key, record in inputs.items():
        value = record["value"]
        if not isinstance(value, dict) or "blocked_actions" not in value:
            continue
        shared = value.get("shared_with", [])
        if (
            not isinstance(value["blocked_actions"], list)
            or not value["blocked_actions"]
            or not all(isinstance(item, str) and item for item in value["blocked_actions"])
            or not isinstance(value.get("release_condition"), str)
            or not value["release_condition"].strip()
            or not isinstance(shared, list)
            or any(env not in ("dev", "test", "staging", "prod", "sandbox") for env in shared)
        ):
            raise ValueError("A scoped hold requires blocked actions and a release condition")
        affected = set(record["environments"]) | set(shared)
        if action in value["blocked_actions"] and affected.intersection(environments):
            if action in released.get(key, set()):
                continue
            holds.append({"input_id": key, "owner": record["owner"], "release_condition": value["release_condition"]})
    return {
        "status": "blocked" if holds else "current",
        "environments": environments,
        "holds": holds,
        "permission_granted": False,
    }


def _feasibility_validation(project: str, data: dict, snapshot: Path) -> dict[str, str]:
    record = material_inputs(data).get("azure_read_scope")
    if (
        not enabled(data)
        or not record
        or not isinstance(record["value"], dict)
        or record["value"].get("policy_read_scope") != "subscription-and-inherited"
    ):
        raise ValueError("Explicit target/read scope is required before policy discovery")
    scope = record["value"]
    private_directory = None
    if "scope_ref" in scope:
        from .policy_source import private_scope

        scope, private_directory = private_scope(project, data)
    multiple = "subscription_ids" in scope
    subscriptions = scope.get("subscription_ids") if multiple else [scope.get("subscription_id")]
    if (
        (multiple and "subscription_id" in scope)
        or not isinstance(subscriptions, list)
        or not subscriptions
        or any(not isinstance(item, str) or not item.strip() or item != item.strip() for item in subscriptions)
        or len({item.lower() for item in subscriptions}) != len(subscriptions)
    ):
        raise ValueError("Explicit target/read scope requires unique nonempty subscription IDs")
    root = workspace_root_for()

    def evidence_path(candidate: Path) -> Path:
        if private_directory is not None:
            from .policy_source import private_evidence_path

            return private_evidence_path(private_directory, candidate)
        target = candidate.resolve()
        if candidate.is_symlink() or not target.is_relative_to(root.resolve()):
            raise ValueError("Policy evidence must remain in the workspace")
        if not target.is_file():
            raise ValueError(f"Preliminary policy evidence is missing: {candidate}")
        return target

    target = evidence_path(snapshot)
    snapshots = {subscriptions[0]: target}
    if multiple:
        index = json.loads(target.read_text(encoding="utf-8"))
        entries = index.get("subscriptions") if isinstance(index, dict) else None
        if not isinstance(entries, list) or not entries:
            raise ValueError("Multi-subscription policy evidence requires a subscriptions index")
        snapshots = {}
        for entry in entries:
            if (
                not isinstance(entry, dict)
                or not isinstance(entry.get("subscription_id"), str)
                or not isinstance(entry.get("path"), str)
                or not entry["path"].strip()
                or Path(entry["path"]).is_absolute()
            ):
                raise ValueError("Policy subscription index requires subscription_id and index-relative path")
            identity = entry["subscription_id"].lower()
            if identity in snapshots:
                raise ValueError("Duplicate policy subscription snapshot")
            snapshots[identity] = target.parent / entry["path"]
        if set(snapshots) != {item.lower() for item in subscriptions}:
            raise ValueError("Policy snapshots must cover exactly every subscription in the authorized read scope")
        if len({item.resolve() for item in snapshots.values()}) != len(snapshots):
            raise ValueError("Each subscription requires a distinct policy snapshot")

    script = resolve_plugin_asset(".github/skills/apex-azure-governance-discovery/scripts/discover.py", root)
    revisions = {}
    failures = []
    for subscription, candidate in snapshots.items():
        try:
            candidate = evidence_path(candidate)
        except ValueError as error:
            failures.append(str(error) if private_directory is not None else f"{subscription}: {error}")
            continue
        envelope = json.loads(candidate.read_text(encoding="utf-8"))
        if (
            envelope.get("source") == "alz-corp-default"
            or envelope.get("provenance", {}).get("verified_against_tenant") is False
        ):
            failures.append("Assumed Corp evidence cannot attest tenant policy")
            continue
        cached_rg = ((envelope.get("discovery_metadata") or {}).get("scope") or {}).get("resource_group")
        validate_cmd = [
            sys.executable,
            str(script),
            "--project",
            project,
            "--subscription",
            subscription,
            *(["--resource-group", cached_rg] if isinstance(cached_rg, str) and cached_rg.strip() else []),
            "--out",
            str(candidate),
            "--validate-only",
        ]
        result = subprocess.run(
            validate_cmd,
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            if private_directory is not None:
                failures.append("Private policy evidence is incomplete, stale or differently scoped")
            else:
                failures.append(f"{subscription}: {result.stdout} {result.stderr}")
        revisions[str(candidate.relative_to(private_directory or root.resolve()))] = file_revision(candidate)
    if failures:
        raise ValueError(
            f"Preliminary policy evidence is incomplete, stale or differently scoped: {'; '.join(failures)}"
        )
    for name, revision in revisions.items():
        data.input_revisions[(private_directory or root) / name] = revision
    data.input_revisions[target] = file_revision(target)
    return revisions if multiple else {}


def bind_feasibility(project: str, data: dict, snapshot: Path) -> None:
    snapshots = _feasibility_validation(project, data, snapshot)
    root = workspace_root_for()
    private = "scope_ref" in material_inputs(data)["azure_read_scope"]["value"]
    if private:
        from .policy_source import private_scope

        _, root = private_scope(project, data)
    data.setdefault("metadata", {})["policy_feasibility"] = {
        "path": str(snapshot.resolve().relative_to(root.resolve())),
        "sha256": file_revision(snapshot),
        "read_scope": digest(material_inputs(data)["azure_read_scope"]),
        **({"private": True} if private else {}),
        **({"snapshots": snapshots} if snapshots else {}),
    }


def check_feasibility(project: str, data: dict) -> str:
    source = material_inputs(data).get("policy_source", {}).get("value", {})
    if source.get("kind") == "assumed-corp":
        from .policy_source import assumed_baseline

        baseline = assumed_baseline(data)
        data.input_revisions[baseline] = file_revision(baseline)
        return "assumed_corp_not_tenant_verified"
    if "azure_read_scope" not in material_inputs(data):
        return "provisional_no_authorized_target"
    record = data.get("metadata", {}).get("policy_feasibility")
    if not record or record["read_scope"] != digest(material_inputs(data)["azure_read_scope"]):
        raise ValueError("Early policy feasibility is missing or target/read scope changed")
    root = workspace_root_for()
    if record.get("private"):
        from .policy_source import private_scope

        _, root = private_scope(project, data)
    snapshot = root / record["path"]
    if not snapshot.exists():
        snapshot = resolve_contract_path(project, Path(record["path"]).name)
    snapshots = _feasibility_validation(project, data, snapshot)
    if file_revision(snapshot) != record["sha256"]:
        raise ValueError("Policy evidence changed; explicit owner refresh binding required")
    if snapshots != record.get("snapshots", {}):
        raise ValueError("Policy subscription evidence changed; explicit owner refresh binding required")
    return "current"
