"""apex-recall complete-step — mark a step as complete.

Runtime challenger-review gate
------------------------------
APEX requires an adversarial challenger pass on every creative artifact at
Steps 1, 2, 3.5 (when governance constraints were discovered), and 4 — see
``AGENTS.md`` ``Agent Workflow`` table. ``complete-step`` is the only
workflow chokepoint every agent must hit before handoff, so the gate lives
here. If the gating artifact for a review-mandated step exists in
``agent-output/{project}/`` but its matching ``challenge-findings-*.json``
sidecar is missing or unreadable, this command **refuses** to mark the
step complete (exit code 2) — blocking every downstream agent until the
review is run.

Present reviews must also match the expected artifact/lens, contain no
must-fix findings, and pass the workspace Node validator's strict freshness
check. Invalid present evidence cannot be waived with a missing-review skip.

Opt-out: ``--allow-missing-challenger`` together with
``--challenger-skip-reason "<text>"`` records an auditable skip in session
state. Both flags are required for opt-out; the reason persists in
``decisions.challenger_skip[]`` for post-mortem review.
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
from pathlib import Path

from ..state_writer import (
    _iso_now,
    check_state_revision,
    file_revision,
    migrate_to_v3,
    project_dir,
    read_state,
    resolve_plugin_asset,
    resolve_review_path,
    session_state_path,
    validate_step_key,
    workspace_root_for,
    write_state,
)
from ..step2_gate import report_residue, step2_residue
from ..step_order import check_order, report_order_error

# Step -> (gating artifact, required findings sidecar) for review-mandated
# steps. AGENTS.md "Agent Workflow" table is the source of truth; keep in
# sync. Steps 3/5/6/7 have no mandatory single-pass comprehensive review.
_CHALLENGER_GATE: dict[str, tuple[str, str]] = {
    "1": ("01-requirements.md", "challenge-findings-requirements.json"),
    "2": ("02-architecture-assessment.md", "challenge-findings-architecture.json"),
    # Step 3_5 governance is conditional - review only required if the
    # governance constraints artifact was actually produced.
    "3_5": ("04-governance-constraints.md", "challenge-findings-governance-constraints-pass1.json"),
    "4": ("04-implementation-plan.md", "challenge-findings-plan.json"),
}


def _review_paths(project: str, step: str, governance_review: Path | None = None) -> list[tuple[Path, Path]]:
    gate = _CHALLENGER_GATE.get(step)
    if not gate:
        return []
    gates = [gate]
    pdir = project_dir(project)
    if step in ("2", "4"):
        state = read_state(session_state_path(project))
        decisions = state.get("decisions")
        if isinstance(decisions, dict) and decisions.get("review_depth") == "deep":
            stem = gate[1].removesuffix(".json")
            gates[0] = (gate[0], f"{stem}-pass1.json")
            complexity = decisions.get("complexity", "")
            max_passes = (
                3 if (step == "2" and complexity == "complex") else (2 if complexity in ("standard", "complex") else 1)
            )
            for pass_num in range(2, max_passes + 1):
                extra_sidecar = f"{stem}-pass{pass_num}.json"
                if resolve_review_path(pdir, extra_sidecar).is_file():
                    gates.append((gate[0], extra_sidecar))
    if step == "2":
        gates.append(("03-des-cost-estimate.md", "challenge-findings-cost-estimate.json"))
    if step in ("3_5", "4") and governance_review is not None:
        return [(pdir / gate[0], governance_review)]
    produced = any((pdir / gating_name).is_file() for gating_name, _ in gates)
    from ..practical import cycle_paths

    gates = cycle_paths(read_state(session_state_path(project)), step, gates)
    return [
        (pdir / gating_name, resolve_review_path(pdir, sidecar_name))
        for gating_name, sidecar_name in gates
        if (pdir / gating_name).is_file() or (step == "2" and produced)
    ]


def _challenger_findings_missing(
    project: str, step: str, governance_review: Path | None = None
) -> tuple[bool, str | None, str | None]:
    """Return (blocked, gating_path, sidecar_path) for missing/unreadable evidence."""
    gating_path = sidecar_path = None
    for gating_path, sidecar_path in _review_paths(project, step, governance_review):
        if not sidecar_path.is_file():
            return (True, str(gating_path), str(sidecar_path))
        try:
            text = sidecar_path.read_text(encoding="utf-8").strip()
            if not text:
                return (True, str(gating_path), str(sidecar_path))
            json.loads(text)
        except OSError, UnicodeError, json.JSONDecodeError:
            return (True, str(gating_path), str(sidecar_path))

    return (False, str(gating_path) if gating_path else None, str(sidecar_path) if sidecar_path else None)


def _has_must_fix(document: dict) -> bool:
    return bool(document.get("must_fix_count")) or any(
        isinstance(finding, dict) and finding.get("severity") == "must_fix" for finding in document["findings"]
    )


def review_verdict(document: dict) -> str | None:
    """Reviewers persist counts, not overall_assessment; unresolved must_fix is NEEDS_REVISION by definition."""
    explicit = document.get("overall_assessment")
    if explicit is not None:
        return explicit
    return "NEEDS_REVISION" if _has_must_fix(document) else None


def _challenger_findings_invalid(
    project: str,
    step: str,
    governance_review: Path | None = None,
    allow_unresolved: bool = False,
    *,
    review_paths: list[tuple[Path, Path]] | None = None,
) -> str | None:
    """Validate present reviews before mutation; missing-review bypass cannot waive these checks."""
    root = workspace_root_for()
    validator = resolve_plugin_asset("tools/scripts/validate-challenger-findings.mjs", root)
    paths = _review_paths(project, step, governance_review) if review_paths is None else review_paths
    for artifact, sidecar in paths:
        if not sidecar.is_file():
            continue
        try:
            document = json.loads(sidecar.read_text(encoding="utf-8"))
            if not isinstance(document, dict) or not isinstance(document.get("findings"), list):
                return f"{sidecar}: invalid single-review findings payload"
            if not artifact.is_file():
                return f"{artifact}: required reviewed artifact is missing"
            challenged = document.get("challenged_artifact")
            if not isinstance(challenged, str) or (root / challenged).resolve() != artifact.resolve():
                return f"{sidecar}: challenged_artifact does not match the gating artifact"
            expected_type = {
                "1": "requirements",
                "2": "architecture",
                "3_5": "governance-constraints",
                "4": "implementation-plan",
            }[step]
            expected_focus = "governance-reconciliation" if step == "3_5" else "comprehensive"
            expected_pass = int(sidecar.stem.rsplit("-pass", 1)[1]) if governance_review is not None else 1
            allowed_focuses = {expected_focus}
            if artifact.name == "03-des-cost-estimate.md":
                expected_type, expected_focus = "cost-estimate", "cost-feasibility"
                allowed_focuses = {expected_focus}
            elif "-pass" in sidecar.stem and step in ("2", "4") and governance_review is None:
                state_decisions = read_state(session_state_path(project)).get("decisions", {})
                if isinstance(state_decisions, dict) and state_decisions.get("review_depth") == "deep":
                    pass_suffix = sidecar.stem.rsplit("-pass", 1)[1]
                    if pass_suffix.isdigit():
                        expected_pass = int(pass_suffix)
                    deep_focus_map = {1: "security-governance", 2: "architecture-reliability", 3: "cost-feasibility"}
                    expected_focus = deep_focus_map.get(expected_pass, "security-governance")
                    allowed_focuses = {expected_focus}
                    if expected_pass == 1 and state_decisions.get("complexity") == "simple":
                        allowed_focuses = {"security-governance", "comprehensive"}
            if document.get("artifact_type") != expected_type or document.get("review_focus") not in allowed_focuses:
                return f"{sidecar}: review type/focus does not match the required gate"
            from ..practical import _has_completed_cycle_attempt, enabled

            state_data = read_state(session_state_path(project))
            doc_pass = document.get("pass_number")
            doc_request_id = (
                document.get("review_execution", {}).get("request_id")
                if isinstance(document.get("review_execution"), dict)
                else None
            )
            review_cycles = state_data.get("decisions", {}).get("review_cycles") or {}
            review_attempts = state_data.get("review_attempts") or []
            is_attributed_closure_pass = (
                enabled(state_data)
                and type(doc_pass) is int
                and doc_pass >= expected_pass
                and isinstance(doc_request_id, str)
                and bool(doc_request_id.strip())
                and any(
                    isinstance(cycle, dict)
                    and cycle.get("step") == step
                    and cycle.get("current_path") == sidecar.name
                    and cycle.get("artifact") == challenged
                    and cycle.get("lens") == document.get("review_focus")
                    and (cycle.get("current_pass_number", cycle.get("pass_number")) == doc_pass)
                    and (cycle.get("current_request_id") in (None, doc_request_id))
                    and _has_completed_cycle_attempt(review_attempts, cid, doc_request_id)
                    for cid, cycle in review_cycles.items()
                )
            )
            if type(doc_pass) is not int or (doc_pass != expected_pass and not is_attributed_closure_pass):
                return f"{sidecar}: required pass-{expected_pass} review is invalid"
            if document.get("overall_assessment") in ("BLOCKED", "FAILED"):
                return f"{sidecar}: reviewer reported blocked/failed"
            is_closure_receipt = any(
                isinstance(cycle, dict)
                and cycle.get("step") == step
                and cycle.get("current_path") == sidecar.name
                and Path(cycle.get("canonical_path", "")).name != sidecar.name
                and int(cycle.get("calls", 0)) >= 2
                for cycle in review_cycles.values()
            )
            if (
                not allow_unresolved
                and enabled(state_data)
                and review_verdict(document) == "NEEDS_REVISION"
                and (_has_must_fix(document) or not is_closure_receipt)
            ):
                return f"{sidecar}: current practical review requires revision; disposition is not closure"
            if not allow_unresolved and (
                document.get("must_fix_count") != 0
                or any(
                    not isinstance(finding, dict) or finding.get("severity") == "must_fix"
                    for finding in document["findings"]
                )
            ):
                return f"{sidecar}: unresolved must_fix findings; decisions are not closure evidence"
            if allow_unresolved and _has_must_fix(document) and review_verdict(document) != "NEEDS_REVISION":
                return f"{sidecar}: unresolved findings must retain NEEDS_REVISION, not {review_verdict(document)}"
            if not validator.is_file():
                return f"{validator}: required strict review validator unavailable"
            result = subprocess.run(
                ["node", str(validator.resolve()), "--verify-cache", str(sidecar.resolve())],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            if result.returncode != 0:
                return f"{sidecar}: strict review validation failed: {(result.stdout + result.stderr)[-3000:]}"
        except (OSError, UnicodeError, ValueError, subprocess.SubprocessError) as error:
            return f"{sidecar}: review verification unavailable or invalid ({error})"
    return None


def _report_invalid_review(project: str, step: str, reason: str, as_json: bool) -> int:
    message = {
        "project": project,
        "step": step,
        "error": "challenger_findings_invalid",
        "reason": reason,
        "remediation": (
            "Return to the artifact owner for a current shared structured review and blocker closure. "
            "10-Challenger is an optional coordinator, not a required handoff. "
            "Preserve retry limits; do not restamp hashes."
        ),
    }
    print(json.dumps(message) if as_json else f"Refusing completion: {reason}\n{message['remediation']}")
    return 2


def _record_skip(data: dict, step: str, reason: str, now: str) -> None:
    """Persist an audit trail for --allow-missing-challenger opt-outs."""
    decisions = data.setdefault("decisions", {})
    skips = decisions.setdefault("challenger_skip", [])
    skips.append({"step": step, "reason": reason, "recorded": now})


def is_audited_replay(data: dict, step: str) -> bool:
    """True when the step is already complete via a logged skip, so a replay needs no flags again."""
    if data.get("steps", {}).get(step, {}).get("status") != "complete":
        return False
    skips = data.get("decisions", {}).get("challenger_skip", [])
    return any(s.get("step") == step and str(s.get("reason", "")).strip() for s in skips)


def _select_replacement_review(
    project: str, step: str, args, state: dict | None = None
) -> tuple[Path | None, dict | None]:
    governance = getattr(args, "governance_review", None) is not None or bool(
        getattr(args, "governance_review_reason", None)
    )
    plan = getattr(args, "plan_review", None) is not None or bool(getattr(args, "plan_review_reason", None))
    if governance and plan:
        raise ValueError("Select only one step-specific replacement review")
    option, expected_step, label, stem = (
        ("plan_review", "4", "Plan", "plan")
        if plan
        else ("governance_review", "3_5", "Governance", "governance-constraints")
    )
    selected = getattr(args, option, None)
    reason = (getattr(args, f"{option}_reason", None) or "").strip()
    if selected is None and not reason:
        state = state if state is not None else read_state(session_state_path(project))
        stored = state.get("review_selections", {}).get(step)
        if stored is None:
            return None, None
        if not isinstance(stored, dict) or stored.get("schema_version") != "review-selection-v1":
            raise ValueError("Unsupported review selection; explicit owner migration required")
        from types import SimpleNamespace

        prefix = "plan" if step == "4" else "governance"
        selected_path, selection = _select_replacement_review(
            project,
            step,
            SimpleNamespace(
                **{
                    f"{prefix}_review": stored.get("path"),
                    f"{prefix}_review_reason": "Reuse explicitly stored review selection",
                    "allow_missing_challenger": getattr(args, "allow_missing_challenger", False),
                }
            ),
            state,
        )
        if file_revision(selected_path) != stored.get("sha256"):
            raise ValueError("Selected review bytes changed; explicit owner resolution required")
        if any(stored.get(key) != selection["stored"].get(key) for key in ("pass_number", "review_focus", "path")):
            raise ValueError("Stored selection metadata does not match selected evidence")
        selection["stored"] = stored
        return selected_path, selection
    if step != expected_step or not selected or not reason:
        raise ValueError(
            f"{label} replacement selection requires Step {expected_step}, a review path and its audit reason"
        )
    if plan:
        state = state if state is not None else read_state(session_state_path(project))
        if state.get("decisions", {}).get("review_depth") == "deep":
            raise ValueError(
                "--plan-review selects a default comprehensive confirmation, not a deep-review lens replacement"
            )
    if getattr(args, "allow_missing_challenger", False):
        raise ValueError("A selected review cannot use the missing-review bypass")
    pdir = project_dir(project).resolve()
    root = workspace_root_for()
    candidate = Path(selected)
    if not candidate.is_absolute():
        candidate = root / candidate
    if not candidate.exists():
        candidate = resolve_review_path(pdir, candidate.name)
    if candidate.is_symlink() or candidate.parent.resolve() not in (pdir, pdir / "reviews") or not candidate.is_file():
        raise ValueError("Selected review must be a regular, non-symlink file in the current project")
    match = re.fullmatch(rf"challenge-findings-{stem}-pass([2-9][0-9]*|1[0-9]+)\.json", candidate.name)
    if not match:
        raise ValueError(
            f"Select an explicitly authorized later {label} pass using its canonical filename "
            f"challenge-findings-{stem}-pass<N>.json (N >= 2)"
        )
    original = resolve_review_path(pdir, _CHALLENGER_GATE[expected_step][1])
    if not original.is_file():
        raise ValueError(f"Preserve the original {label} review before selecting a replacement")
    digest = hashlib.sha256(candidate.read_bytes()).hexdigest()
    entry = {
        "decision": f"Select {label} replacement review for completion",
        "rationale": f"{reason}; review={candidate.name}; pass={match[1]}; sha256={digest}",
        "step": expected_step,
    }
    entry["stored"] = {
        "schema_version": "review-selection-v1",
        "path": str(candidate.resolve().relative_to(root)),
        "sha256": digest,
        "pass_number": int(match[1]),
        "review_focus": "comprehensive" if plan else "governance-reconciliation",
        "input_coverage": "primary-and-review-guidance",
    }
    return candidate.resolve(), entry


def _select_governance_review(project: str, step: str, args) -> tuple[Path | None, dict | None]:
    return _select_replacement_review(project, step, args)


def watch_review_inputs(data, project: str, step: str, selected: Path | None) -> None:
    root = workspace_root_for()
    pdir = project_dir(project)
    paths = [path for pair in _review_paths(project, step, selected) for path in pair]
    for _, sidecar in _review_paths(project, step, selected):
        if sidecar.is_file():
            try:
                document = json.loads(sidecar.read_text(encoding="utf-8"))
                supporting_paths = [supporting["path"] for supporting in document.get("supporting_inputs", [])]
            except ValueError, TypeError, KeyError, AttributeError:
                continue
            for supporting in supporting_paths:
                if not isinstance(supporting, str):
                    raise ValueError("Review supporting input path must be a string")
                if supporting.startswith("apex-private-policy:"):
                    from ..policy_source import resolve_private_reference

                    supporting_path = resolve_private_reference(supporting, root, project=project, data=data)
                else:
                    supporting_path = root / supporting
                paths.append(supporting_path)
    if step in _CHALLENGER_GATE:
        gating_name, sidecar_name = _CHALLENGER_GATE[step]
        paths += [pdir / gating_name, resolve_review_path(pdir, sidecar_name)]
    if step == "2":
        paths += [
            pdir / "03-des-cost-estimate.md",
            resolve_review_path(pdir, "challenge-findings-cost-estimate.json"),
        ]
    paths += [
        resolve_plugin_asset(name, root)
        for name in [
            ".github/skills/apex-azure-defaults/references/adversarial-checklists.md",
            ".github/skills/apex-azure-defaults/references/adversarial-review-protocol.md",
            "tools/scripts/validate-challenger-findings.mjs",
        ]
    ]
    data.input_revisions.update({path: file_revision(path) for path in paths})


def record_selection(data: dict, step: str, selection: dict | None, now: str) -> None:
    if selection:
        stored = {**selection["stored"]}
        stored.setdefault("selected_at", now)
        data.setdefault("review_selections", {})[step] = stored
        data.setdefault("decision_log", []).append(
            {
                **{key: value for key, value in selection.items() if key != "stored"},
                "timestamp": now,
            }
        )


def run(args) -> int:
    project = args.project
    step = validate_step_key(args.step)
    as_json = getattr(args, "json", False)
    allow_missing = getattr(args, "allow_missing_challenger", False)
    skip_reason = (getattr(args, "challenger_skip_reason", None) or "").strip()
    data = read_state(session_state_path(project))

    try:
        check_order(data, step, getattr(args, "allow_out_of_order", None), _iso_now(), completing=True)
    except ValueError as error:
        return report_order_error(project, step, error, as_json)

    if step == "2" and data.get("steps", {}).get(step, {}).get("status") != "complete":
        residue = step2_residue(project)
        if residue:
            return report_residue(project, residue, as_json)

    try:
        from ..practical import check_views

        check_views(project, data, step)
        governance_review, selection = _select_replacement_review(project, step, args, data)
        watch_review_inputs(data, project, step, governance_review)
        if selection and data.input_revisions[governance_review] != selection["stored"]["sha256"]:
            raise ValueError("Selected review changed before validation")
    except (OSError, ValueError) as error:
        return _report_invalid_review(project, step, str(error), as_json)
    blocked, gating_path, sidecar_path = _challenger_findings_missing(project, step, governance_review)
    if blocked and not allow_missing and is_audited_replay(data, step):
        blocked = False
    if blocked and not allow_missing:
        msg = {
            "project": project,
            "step": step,
            "error": "challenger_findings_missing",
            "gating_artifact": gating_path,
            "required_sidecar": sidecar_path,
            "remediation": (
                "Ask the artifact owner to invoke challenger-review-subagent and record its actual "
                "attributed findings against the gating artifact, then re-run `apex-recall complete-step`. "
                "10-Challenger is an optional coordinator. To bypass "
                "intentionally, pass --allow-missing-challenger "
                '--challenger-skip-reason "..."'
            ),
        }
        if as_json:
            print(json.dumps(msg))
        else:
            print(
                f"Refusing to complete step {step}: required challenger findings "
                f"missing.\n  gating artifact: {gating_path}\n  required sidecar: "
                f"{sidecar_path}\n  -> {msg['remediation']}"
            )
        return 2

    if blocked and allow_missing and not skip_reason:
        msg = {
            "project": project,
            "step": step,
            "error": "challenger_skip_reason_required",
            "remediation": 'Provide --challenger-skip-reason "<auditable reason>"',
        }
        if as_json:
            print(json.dumps(msg))
        else:
            print('--allow-missing-challenger requires --challenger-skip-reason "<reason>" for the audit trail.')
        return 2

    from ..risk_gate import COMPLETION_ACTIONS, evaluate_gate, record_authorization

    risk_result = None
    try:
        if step in COMPLETION_ACTIONS and (
            data.get("risk_authorizations") or getattr(args, "risk_authorization", None)
        ):
            risk_result = evaluate_gate(project, data, COMPLETION_ACTIONS[step], args, selected=governance_review)
        else:
            if getattr(args, "risk_authorization", None) or getattr(args, "risk_approval", None):
                raise ValueError("Risk authorization is supported only for Plan/CodeGen/lab deployment actions")
            invalid = _challenger_findings_invalid(project, step, governance_review)
            if invalid:
                raise ValueError(invalid)
    except ValueError as error:
        return _report_invalid_review(project, step, str(error), as_json)
    check_state_revision(data, session_state_path(project))

    prior = data.get("review_selections", {}).get(step)
    selected = selection.get("stored") if selection else None
    same_selection = (
        not selected
        or prior
        and all(prior.get(key) == value for key, value in selected.items() if key != "selected_at")
    )
    same_risk = (
        not risk_result
        or not risk_result.get("record")
        or data.get("risk_authorizations", {}).get(risk_result["action"]) == risk_result["record"]
    )
    if data.get("steps", {}).get(step, {}).get("status") == "complete" and same_selection and same_risk:
        if step == "4" and not (data.get("metadata") or {}).get("plan_lock"):
            from ..reopen import set_plan_lock

            set_plan_lock(data, _iso_now())
            write_state(project, data)
        print(
            json.dumps(
                {
                    "project": project,
                    "step": step,
                    "status": "complete",
                    "outcome": "already_applied",
                    "completed": data["steps"][step].get("completed"),
                }
            )
            if as_json
            else f"Step {step} already complete"
        )
        return 0
    data = migrate_to_v3(data)

    step_data = data["steps"].get(step, {})
    now = _iso_now()
    step_data["status"] = "complete"
    step_data["completed"] = step_data.get("completed") or now
    step_data["sub_step"] = None
    from ..practical import enabled

    if enabled(data):
        step_data["completed_environments"] = data["decisions"]["phase_scopes"][step]["environments"]
    data["steps"][step] = step_data
    if step == "4":
        from ..reopen import set_plan_lock

        set_plan_lock(data, now)

    if blocked and allow_missing:
        _record_skip(data, step, skip_reason, now)
    record_selection(data, step, selection, now)
    record_authorization(data, risk_result, now)

    write_state(project, data)

    # Additive hint (#425): surface the preferred atomic alternative on every
    # successful complete-step. Agents that parse --json see it and can adapt;
    # the human-readable path stays clean (no stderr pollution).
    next_step = _next_step_key(step)
    hint = (
        f"prefer `apex-recall transition {project} --from-step {step} "
        f"--to-step {next_step} --complete --decision <k=v>` when also "
        "recording decisions or starting the next step (atomic, single "
        "00-session-state.json write)."
    )

    result = {"project": project, "step": step, "status": "complete", "completed": step_data["completed"]}
    if risk_result:
        result["review_gate"] = risk_result["status"]
        result["unresolved_findings"] = risk_result["unresolved_findings"]
    if blocked and allow_missing:
        result["challenger_skip_recorded"] = True
    result["hint"] = hint
    if as_json:
        print(json.dumps(result))
    else:
        print(f"Step {step} completed for {project}")

    return 0


# Step ordering for the JSON hint. Mirrors the workflow graph at
# .github/skills/apex-workflow-engine/templates/workflow-graph.json. Keep in
# sync if the workflow changes.
_STEP_ORDER = ["1", "2", "3", "3_5", "4", "5", "6", "7"]


def _next_step_key(step: str) -> str:
    """Return the next step in the workflow, or 'next' if at the end."""
    try:
        idx = _STEP_ORDER.index(step)
    except ValueError:
        return "next"
    if idx + 1 >= len(_STEP_ORDER):
        return "next"
    return _STEP_ORDER[idx + 1]
