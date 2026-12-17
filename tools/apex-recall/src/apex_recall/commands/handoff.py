"""'apex-recall handoff' command — deterministic next-step handoff contract."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from ..config import get_agent_output_dir
from ..state_writer import (
    check_state_revision,
    project_dir,
    read_state,
    resolve_project_file,
    session_state_path,
    workspace_root_for,
)

STEP_ORDER = ("1", "2", "3", "3_5", "4", "5", "6", "7")

STEP_NAMES = {
    "1": "Requirements",
    "2": "Architecture",
    "3": "Design",
    "3_5": "Governance",
    "4": "IaC Plan",
    "5": "IaC Code",
    "6": "Deploy",
    "7": "As-Built",
}

CANONICAL_STEP_ARTIFACTS = {
    "1": [
        "01-requirements.md",
        "sku-manifest.json",
        "sku-manifest.md",
        "challenge-findings-requirements.json",
    ],
    "2": [
        "02-architecture-assessment.md",
        "02-cost-estimate.json",
        "03-des-cost-estimate.md",
        "03-des-sku-comparison.md",
        "sku-manifest.json",
        "sku-manifest.md",
        "challenge-findings-architecture.json",
        "challenge-findings-cost-estimate.json",
    ],
    "3": [
        "03-des-diagram.py",
        "03-des-diagram.png",
        "03-des-diagram.mmd",
    ],
    "3_5": [
        "04-policy-feasibility.json",
        "04-governance-constraints.json",
        "04-governance-constraints.md",
        "challenge-findings-governance-constraints-closure1.json",
        "challenge-findings-governance-constraints-pass1.json",
    ],
    "4": [
        "04-implementation-plan.md",
        "04-iac-contract.json",
        "04-policy-property-map.json",
        "04-environment-manifest.json",
        "challenge-findings-plan.json",
    ],
    "5": [
        "05-implementation-reference.md",
        "05-iac-handoff.json",
    ],
    "6": [
        "06-deployment-summary.md",
    ],
    "7": [
        "07-ab-operations-manual.md",
    ],
}


_LEGACY_AGENT_ALIASES: dict[str, str] = {
    "01-Orchestrator": "APEX",
    "02-Requirements": "Requirements",
    "03-Architect": "Architect",
    "04-Design": "Design",
    "04g-Governance": "Governance",
    "05-IaC Planner": "IaC Planner",
    "06-CodeGen": "CodeGen",
    "06b-Bicep CodeGen": "CodeGen",
    "06t-Terraform CodeGen": "CodeGen",
    "07-Deploy": "Deploy",
    "07b-Bicep Deploy": "Deploy",
    "07t-Terraform Deploy": "Deploy",
    "08-As-Built": "As-Built",
}


def normalize_agent_label(label: str | None) -> str:
    raw = (label or "").strip()
    return _LEGACY_AGENT_ALIASES.get(raw, raw)


def _resolve_owner(step: str, iac_tool: str, step_entry: dict) -> str:
    if step == "1":
        return "Requirements"
    if step == "2":
        return "Architect"
    if step == "3":
        return "Design"
    if step == "3_5":
        return "Governance"
    if step == "4":
        return "IaC Planner"
    if step == "5":
        return "CodeGen"
    if step == "6":
        return "Deploy"
    if step == "7":
        return "As-Built"
    return normalize_agent_label(step_entry.get("agent")) or "APEX"


def _discover_projects() -> list[tuple[str, Path, dict]]:
    out_dir = get_agent_output_dir()
    if not out_dir.exists():
        return []
    found = []
    for child in sorted(out_dir.iterdir()):
        if not child.is_dir() or child.name.startswith(("_", ".")):
            continue
        state_file = session_state_path(child.name)
        if state_file.is_file():
            try:
                data = read_state(state_file)
                if isinstance(data, dict):
                    found.append((child.name, state_file, data))
            except Exception:
                continue
    return found


def _select_active_step(steps: dict, decisions: dict, current_step: object = None) -> str:
    skip_design = str(decisions.get("design_artifacts", "")).lower() == "skip"
    cur_key = str(current_step).replace(".", "_") if current_step is not None else ""
    if (
        cur_key in STEP_ORDER
        and not (cur_key == "3" and skip_design)
        and steps.get(cur_key, {}).get("status") == "in_progress"
    ):
        return cur_key
    for key in STEP_ORDER:
        if key == "3" and skip_design:
            continue
        if steps.get(key, {}).get("status") == "in_progress":
            return key
    for key in STEP_ORDER:
        if key == "3" and skip_design:
            continue
        status = steps.get(key, {}).get("status", "pending")
        if status in ("pending", "stale", "not_started"):
            return key
    return "7"


def _prerequisite_recovery(project: str, data: dict, active_step: str) -> dict:
    """Orient recovery through the existing completion validators; never grant or mutate authority."""
    from ..practical import check_views, digest, enabled, projection
    from ..risk_gate import evaluate_gate
    from ..step_order import PREDECESSOR
    from .complete_step import (
        _CHALLENGER_GATE,
        _challenger_findings_invalid,
        _review_paths,
        _select_replacement_review,
        is_audited_replay,
        watch_review_inputs,
    )

    root = workspace_root_for()
    directory = project_dir(project)
    steps = data.get("steps", {})
    decisions = data.get("decisions", {})
    blocked = []
    review_results = []
    cycle_results = []
    practical = enabled(data)
    step = PREDECESSOR.get(active_step)
    if step is not None and step in _CHALLENGER_GATE and steps.get(step, {}).get("status") == "complete":
        errors = []
        cycle_needs_review = {}
        current_projection = None
        if practical:
            try:
                current_projection = digest(projection(data, step))
                check_views(project, data, step)
            except (OSError, ValueError) as error:
                errors.append({"kind": "assessment", "detail": str(error)})
        try:
            selected, selection = _select_replacement_review(project, step, SimpleNamespace(), data)
            try:
                watch_review_inputs(data, project, step, selected)
            except (OSError, ValueError) as error:
                errors.append({"kind": "review", "detail": str(error)})
            if step == "4" and data.get("risk_authorizations"):
                evaluate_gate(project, data, "plan-complete", selected=selected)
                paths = []
            else:
                paths = _review_paths(project, step, selected)
            primary = directory / _CHALLENGER_GATE[step][0]
            if not primary.is_file():
                errors.append(
                    {"kind": "artifact", "detail": f"Completed prerequisite artifact is missing: {primary.name}"}
                )
            audited_skip = selected is None and selection is None and is_audited_replay(data, step)
            for artifact, sidecar in paths:
                error = None
                if not sidecar.is_file():
                    if not audited_skip:
                        error = "Required review is missing"
                else:
                    error = _challenger_findings_invalid(
                        project,
                        step,
                        selected,
                        review_paths=[(artifact, sidecar)],
                    )
                artifact_path = artifact.resolve().relative_to(root).as_posix()
                review_results.append(
                    {
                        "step": step,
                        "artifact": artifact_path,
                        "status": "blocked" if error else "current",
                        "error": error,
                    }
                )
                if error:
                    errors.append({"kind": "review", "artifact": artifact_path, "detail": error})
                if practical:
                    try:
                        document = json.loads(sidecar.read_text()) if sidecar.is_file() else {}
                        lens = document.get("review_focus") if isinstance(document, dict) else None
                    except OSError, UnicodeError, ValueError:
                        lens = None
                    for identity, cycle in decisions.get("review_cycles", {}).items():
                        if cycle.get("step") != step or cycle.get("artifact") != artifact_path:
                            continue
                        if lens is not None and cycle.get("lens") != lens:
                            continue
                        if lens is None and sidecar.name not in (
                            Path(cycle["canonical_path"]).name,
                            cycle.get("current_path"),
                        ):
                            continue
                        cycle_needs_review[identity] = bool(error)
        except (OSError, ValueError) as error:
            errors.append({"kind": "review", "detail": str(error)})
        if practical:
            for identity, cycle in decisions.get("review_cycles", {}).items():
                if cycle.get("step") != step:
                    continue
                projection_changed = current_projection is not None and current_projection != cycle["projection"]
                needs_revalidation = cycle_needs_review.get(identity, bool(errors)) or projection_changed
                remaining = max(0, cycle["max_calls"] - cycle["calls"])
                cycle_results.append(
                    {
                        "cycle_id": identity,
                        "step": step,
                        "artifact": cycle["artifact"],
                        "lens": cycle["lens"],
                        "calls": cycle["calls"],
                        "max_calls": cycle["max_calls"],
                        "remaining_calls": remaining,
                        "projection_changed": projection_changed,
                        "revalidation_needed": needs_revalidation,
                        "extension_required_if_review_needed": needs_revalidation
                        and (remaining == 0 or projection_changed),
                    }
                )
                if projection_changed:
                    errors.append(
                        {
                            "kind": "review-scope",
                            "artifact": cycle["artifact"],
                            "detail": (
                                f"Material projection changed for {cycle['lens']}; owner-authorized cycle revision "
                                "is required even with remaining calls."
                            ),
                        }
                    )
        if errors:
            blocked.append(
                {
                    "step": step,
                    "owner": _resolve_owner(step, decisions.get("iac_tool", ""), steps.get(step, {})),
                    "errors": errors,
                }
            )
    check_state_revision(data, session_state_path(project))
    needs_extension = any(item["extension_required_if_review_needed"] for item in cycle_results)
    return {
        "blocked_prerequisites": blocked,
        "reviews": review_results,
        "review_cycles": cycle_results,
        "next_action": {
            "kind": (
                "authorize_recovery_work_package"
                if needs_extension
                else "recover_prerequisites"
                if blocked
                else "continue_stage"
            ),
            "owner": "APEX" if needs_extension else blocked[0]["owner"] if blocked else None,
            "summary": (
                "Use already-granted, scope-matching recovery authority; ask once only for missing owned-repair scope or bounded review extensions."
                if needs_extension
                else "Return affected inputs to their owners, repair and freeze them, then revalidate only affected reviews."
                if blocked
                else "Continue the stage within actual granted scope through its existing approval gate."
            ),
            "permission_granted": False,
        },
    }


def build_handoff_payload(project: str, data: dict, auto_selected: bool = False) -> dict:
    from ..assessment import enabled, handoff

    if enabled(data):
        return handoff(project, data, auto_selected)
    steps = data.get("steps", {}) if isinstance(data.get("steps"), dict) else {}
    decisions = data.get("decisions", {}) if isinstance(data.get("decisions"), dict) else {}
    iac_tool = data.get("iac_tool") or decisions.get("iac_tool") or ""
    region = decisions.get("region") or data.get("region") or "swedencentral"
    workflow_contract = decisions.get("workflow_contract") or "legacy"

    active_step = _select_active_step(steps, decisions, data.get("current_step"))
    step_entry = steps.get(active_step, {}) if isinstance(steps.get(active_step), dict) else {}
    step_status = step_entry.get("status", "pending")
    checkpoint = step_entry.get("sub_step")
    next_owner = _resolve_owner(active_step, iac_tool, step_entry)
    step_name = STEP_NAMES.get(active_step, step_entry.get("name") or f"Step {active_step}")
    recovery = _prerequisite_recovery(project, data, active_step)
    blocked = bool(recovery["blocked_prerequisites"])
    if recovery["next_action"]["owner"] is None:
        recovery["next_action"]["owner"] = next_owner

    completed_steps = [k for k in STEP_ORDER if steps.get(k, {}).get("status") == "complete"]

    pdir = project_dir(project)
    root = workspace_root_for()
    frozen_artifacts: list[str] = []
    seen: set[str] = set()
    for comp_step in completed_steps:
        for rel_name in CANONICAL_STEP_ARTIFACTS.get(comp_step, []):
            candidate = resolve_project_file(pdir, rel_name)
            if candidate.is_file():
                rel_path = candidate.resolve().relative_to(root).as_posix()
                if rel_path not in seen:
                    seen.add(rel_path)
                    frozen_artifacts.append(rel_path)
        for art in steps.get(comp_step, {}).get("artifacts", []) or []:
            if isinstance(art, str):
                art_path = root / art
                if not art_path.is_file():
                    art_path = resolve_project_file(pdir, Path(art).name)
                if art_path.is_file():
                    rel_art = art_path.resolve().relative_to(root).as_posix()
                    if rel_art not in seen:
                        seen.add(rel_art)
                        frozen_artifacts.append(rel_art)

    material_inputs = decisions.get("material_inputs", {}) if isinstance(decisions.get("material_inputs"), dict) else {}
    settled_ids = sorted(material_inputs.keys())

    resume_command = f"/apex-resume {project}"
    checkpoint_clause = f" from checkpoint `{checkpoint}`" if checkpoint else ""
    tool_clause = f", `iac_tool={iac_tool}`" if iac_tool else ""
    delegation_prompt = (
        f"Continue `{project}` at Step {active_step} (`{next_owner}`{tool_clause}) "
        f"under `{workflow_contract}`{checkpoint_clause} and complete the full Step {active_step} "
        f"({step_name}) phase through its required validations and independent challenger review(s) "
        f"to the Step {active_step} approval gate. Preserve all {len(settled_ids)} settled material inputs "
        f"in `apex-recall` and keep completed upstream artifacts read-only unless their owner has explicit recovery scope. "
        "Reuse an actual complete-stage grant or batch only genuinely missing scope/review authority once; "
        "this report grants no operation permission."
    )
    if blocked:
        delegation_prompt = (
            f"Recover `{project}` prerequisites before formal Step {active_step} (`{next_owner}`). "
            f"{recovery['next_action']['summary']} Reuse current evidence and settled answers; "
            "do not repeat successful collection, reset allowances, restamp reviews or infer approval. "
            "Only already-authorized preliminary/owned recovery may continue; obtain missing authority in one consolidated form."
        )

    return {
        "status": "BLOCKED" if blocked else "READY",
        "project": project,
        "auto_selected": auto_selected,
        "workflow_contract": workflow_contract,
        "iac_tool": iac_tool or None,
        "region": region,
        "active_step": active_step,
        "step_name": step_name,
        "step_status": step_status,
        "checkpoint": checkpoint,
        "next_owner": next_owner,
        "completed_steps": completed_steps,
        "frozen_artifacts": frozen_artifacts,
        "settled_material_inputs_count": len(settled_ids),
        "settled_material_input_ids": settled_ids,
        "resume_command": resume_command,
        "delegation_prompt": delegation_prompt,
        "permission_granted": False,
        **recovery,
    }


def run(args) -> int:
    project = getattr(args, "project", None)
    as_json = getattr(args, "json", False)
    auto_selected = False

    if not project:
        discovered = _discover_projects()
        if not discovered:
            payload = {"status": "NO_ACTIVE_PROJECT", "candidates": []}
            print(json.dumps(payload, indent=2) if as_json else "No active APEX projects found in agent-output/.")
            return 1
        in_progress = [
            (name, path, data)
            for name, path, data in discovered
            if data.get("assessment_run", {}).get("status") == "in_progress"
            or any(isinstance(s, dict) and s.get("status") == "in_progress" for s in (data.get("steps") or {}).values())
        ]
        pool = in_progress if len(in_progress) == 1 else discovered if len(discovered) == 1 else []
        if len(pool) == 1:
            project, _, data = pool[0]
            auto_selected = True
        else:
            candidates = [name for name, _, _ in (in_progress or discovered)]
            payload = {"status": "AMBIGUOUS_PROJECT", "candidates": candidates}
            if as_json:
                print(json.dumps(payload, indent=2))
            else:
                print(f"Multiple projects found ({', '.join(candidates)}); specify `apex-recall handoff <project>`.")
            return 1
    else:
        state_file = session_state_path(project)
        if not state_file.is_file():
            payload = {"status": "PROJECT_NOT_FOUND", "project": project}
            print(json.dumps(payload, indent=2) if as_json else f"Project '{project}' not found at {state_file}.")
            return 1
        data = read_state(state_file)

    payload = build_handoff_payload(project, data, auto_selected=auto_selected)
    if as_json:
        print(json.dumps(payload, indent=2))
    elif payload.get("workflow_mode") == "assessment":
        print(f"Assessment {project}: {payload['phase']} · {payload['next_owner'] or 'TERMINAL'}")
    elif payload["status"] == "BLOCKED":
        print(
            f"Prerequisite recovery required before Step {payload['active_step']} ({payload['next_owner']}).\n"
            f"  Next action: {payload['next_action']['summary']}\n"
            f"  Owner:       {payload['next_action']['owner']}\n"
            "  No permission or approval is granted by this report."
        )
        for prerequisite in payload["blocked_prerequisites"]:
            print(f"  Blocked prerequisite: Step {prerequisite['step']} · {prerequisite['owner']}")
            for error in prerequisite["errors"]:
                artifact = f"{error['artifact']}: " if error.get("artifact") else ""
                print(f"    - {artifact}{error['detail']}")
        print("Resolve the listed prerequisites through the existing owner before formal downstream progression.")
    else:
        print(
            f"▶ Next Step — Step {payload['active_step']} ({payload['step_name']} · {payload['next_owner']})\n"
            f"  Project:    {payload['project']}\n"
            f"  Checkpoint: {payload['checkpoint'] or 'none'}\n"
            f"  Contract:   {payload['workflow_contract']} | IaC: {payload['iac_tool'] or 'unset'}\n"
            f"  Settled:    {payload['settled_material_inputs_count']} material inputs | "
            f"{len(payload['frozen_artifacts'])} frozen upstream artifacts\n\n"
            f"```text\n{payload['resume_command']}\n```"
        )
    return 0
