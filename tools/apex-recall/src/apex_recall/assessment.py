"""Bounded standalone assessment lifecycle; routing comes from the canonical graph."""

from __future__ import annotations

import json
import re
import struct
import subprocess
import xml.etree.ElementTree as ET
from copy import deepcopy
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

from .state_writer import (
    _iso_now,
    file_revision,
    plugin_assets_root_for,
    project_dir,
    resolve_plugin_asset,
    workspace_root_for,
)

MODE = "assessment"
GRAPH_VERSIONS = frozenset({"3.1", "3.2", "3.3"})
BUNDLE_V1 = "assessment-bundle-v1"
BUNDLE_V2 = "assessment-bundle-v2"
BUNDLE_V3 = "assessment-bundle-v3"
CATEGORIES = frozenset({"configuration", "topology", "utilization", "operations", "recovery", "billing", "policy"})
LENSES = {"comprehensive": "architecture", "cost-feasibility": "cost-estimate"}
GROUP_BY = frozenset(
    {
        "ServiceName",
        "ResourceId",
        "ResourceGroupName",
        "ResourceType",
        "ResourceLocation",
        "ChargeType",
        "PricingModel",
        "MeterCategory",
    }
)


def enabled(data: dict) -> bool:
    mode = data.get("decisions", {}).get("workflow_mode")
    if mode not in (None, "", "delivery", MODE):
        raise ValueError(f"Unsupported workflow mode: {mode}")
    return mode == MODE


def profile(root: Path | None = None) -> dict:
    path = resolve_plugin_asset(".github/skills/apex-workflow-engine/templates/workflow-graph.json", root)
    graph = json.loads(path.read_text(encoding="utf-8"))
    version = graph.get("metadata", {}).get("version")
    if version not in GRAPH_VERSIONS:
        raise ValueError("Standalone assessment requires supported graph version 3.1, 3.2 or 3.3")
    result = graph.get("profiles", {}).get(MODE)
    if not isinstance(result, dict) or result.get("entry") != "scope" or result.get("terminal") != "terminal":
        raise ValueError("Invalid assessment graph profile")
    if (
        result.get("workflow_mode") != MODE
        or result.get("scenarios") != ["evidence_only", "requirements_led"]
        or result.get("sources") != ["iac", "azure", "combined"]
    ):
        raise ValueError("Unknown assessment graph profile contract")
    nodes = result.get("nodes", {})
    edges = result.get("edges", [])
    for edge in edges:
        if edge.get("from") not in nodes or edge.get("to") not in nodes:
            raise ValueError("Assessment graph edge escapes its profile")
    if version == "3.2":
        if result.get("bundle_contracts") != [BUNDLE_V1, BUNDLE_V2]:
            raise ValueError("Invalid assessment graph bundle contracts")
        if len(nodes.get("analysis", {}).get("conditional_produces", [])) != 1:
            raise ValueError("Register-capable graph requires analysis output applicability")
    elif version == "3.3":
        if result.get("bundle_contracts") != [BUNDLE_V1, BUNDLE_V2, BUNDLE_V3]:
            raise ValueError("Invalid assessment graph 3.3 bundle contracts")
        if len(nodes.get("analysis", {}).get("conditional_produces", [])) != 2:
            raise ValueError("Visual-capable graph 3.3 requires register and visual analysis output applicability")
    elif "bundle_contracts" in result or any("conditional_produces" in node for node in nodes.values()):
        raise ValueError("Register-capable graph declarations require version 3.2 or 3.3")
    result["_graph_version"] = version
    return result


def route(run: dict, graph: dict) -> list[str]:
    result = [graph["entry"]]
    while result[-1] != graph["terminal"]:
        matches = [
            edge["to"]
            for edge in graph["edges"]
            if edge["from"] == result[-1] and edge.get("scenario", run["scenario"]) == run["scenario"]
        ]
        if len(matches) != 1 or matches[0] in result:
            raise ValueError("Assessment graph route is ambiguous or cyclic")
        result.append(matches[0])
    return result


def bundle_contract(run: dict, graph: dict) -> str:
    contract = run.get("bundle_contract", BUNDLE_V1)
    version = graph.get("_graph_version")
    if (
        contract not in (BUNDLE_V1, BUNDLE_V2, BUNDLE_V3)
        or (contract == BUNDLE_V2 and version not in ("3.2", "3.3"))
        or (contract == BUNDLE_V3 and version != "3.3")
    ):
        raise ValueError("Unsupported assessment bundle contract for this graph reader")
    selection = run.get("action_register", False)
    visual = run.get("visual_charts", False)
    if type(selection) is not bool or type(visual) is not bool or (contract == BUNDLE_V1 and (selection or visual)):
        raise ValueError("Invalid assessment register or visual_charts selection")
    if contract == BUNDLE_V2 and visual:
        raise ValueError("visual_charts requires assessment-bundle-v3")
    if contract in (BUNDLE_V2, BUNDLE_V3) and (
        "action_register" not in run or (run["source"] in ("azure", "combined") and selection is not True)
    ):
        raise ValueError("Register-capable Azure/combined assessment requires action_register:true")
    if contract == BUNDLE_V3 and visual is not True:
        raise ValueError("assessment-bundle-v3 requires visual_charts:true")
    return contract


def output_paths(run: dict, graph: dict, phase: str) -> list[str]:
    """Resolve the graph's bundle/source/explicit-selection contract, never file presence."""
    contract = bundle_contract(run, graph)
    diagram_tool = run.get("diagram_tool", "python")
    if diagram_tool not in ("python", "mermaid"):
        raise ValueError("Unsupported assessment diagram_tool")
    node = graph["nodes"][phase]
    by_tool = node.get("produces_by_diagram_tool")
    if by_tool is not None:
        if (
            not isinstance(by_tool, dict)
            or set(by_tool) != {"python", "mermaid"}
            or any(not isinstance(by_tool[k], list) or not by_tool[k] for k in ("python", "mermaid"))
        ):
            raise ValueError("Invalid produces_by_diagram_tool contract")
        result = list(by_tool[diagram_tool])
    else:
        result = list(node.get("produces", []))
    v2_when = {"bundle_contract": BUNDLE_V2, "sources": ["azure", "combined"], "selection": "action_register"}
    v3_when = {"bundle_contract": BUNDLE_V3, "sources": ["iac", "azure", "combined"], "selection": "visual_charts"}
    for group in node.get("conditional_produces", []):
        if (
            not isinstance(group, dict)
            or set(group) != {"when", "outputs"}
            or group["when"] not in (v2_when, v3_when)
            or not isinstance(group["outputs"], list)
            or not group["outputs"]
        ):
            raise ValueError("Unknown assessment output applicability contract")
        when = group["when"]
        if (
            when == v2_when
            and contract in (BUNDLE_V2, BUNDLE_V3)
            and (run["source"] in when["sources"] or run.get("action_register", False))
        ) or (when == v3_when and contract == BUNDLE_V3 and run.get("visual_charts", False)):
            result.extend(group["outputs"])
    if any(not isinstance(path, str) for path in result) or len(result) != len(set(result)):
        raise ValueError("Invalid or duplicate assessment output paths")
    return result


def required_outputs(run: dict, graph: dict) -> list[str]:
    return [path for phase in route(run, graph) for path in output_paths(run, graph, phase)]


WORKLOAD_CONTEXT_ENUMS = {
    "environment_tier": {"production", "staging", "dev_test", "lab_poc", "sandbox", "unknown"},
    "lifecycle": {"long_lived", "time_boxed", "ephemeral", "decommissioning", "unknown"},
    "criticality": {"mission_critical", "business_critical", "standard", "low", "unknown"},
    "operating_schedule": {"24x7", "business_hours", "on_demand", "unknown"},
    "data_sensitivity": {"public", "internal", "confidential", "regulated", "unknown"},
}
WORKLOAD_CONTEXT_KEYS = set(WORKLOAD_CONTEXT_ENUMS) | {"expected_lifespan_months", "accepted_tradeoffs", "notes"}


def _validate_workload_context(value: object) -> None:
    if not isinstance(value, dict) or set(value) - WORKLOAD_CONTEXT_KEYS:
        raise ValueError("Invalid workload_context object or unknown fields")
    for field, allowed_values in WORKLOAD_CONTEXT_ENUMS.items():
        if field in value and (not isinstance(value[field], str) or value[field] not in allowed_values):
            raise ValueError(f"Invalid workload_context.{field}: {value[field]!r}")
    if "expected_lifespan_months" in value:
        months = value["expected_lifespan_months"]
        if months is not None and (type(months) is not int or not (0 <= months <= 600)):
            raise ValueError("workload_context.expected_lifespan_months must be an integer in [0, 600] or null")
    if "accepted_tradeoffs" in value:
        tradeoffs = value["accepted_tradeoffs"]
        if (
            not isinstance(tradeoffs, list)
            or len(tradeoffs) > 20
            or any(not isinstance(item, str) or not (1 <= len(item) <= 200) for item in tradeoffs)
            or len(tradeoffs) != len(set(tradeoffs))
        ):
            raise ValueError("workload_context.accepted_tradeoffs must be <= 20 unique non-empty strings (max 200 chars)")
    if "notes" in value and (not isinstance(value["notes"], str) or len(value["notes"]) > 1000):
        raise ValueError("workload_context.notes must be a string (max 1000 chars)")


def scope_projection(run: dict) -> dict:
    result = {key: run[key] for key in ("scenario", "source", "scope", "reporting", "receipt")}
    if "workload_context" in run:
        result["workload_context"] = run["workload_context"]
    contract = run.get("bundle_contract", BUNDLE_V1)
    if contract == BUNDLE_V2:
        result.update({key: run[key] for key in ("bundle_contract", "action_register")})
    elif contract == BUNDLE_V3:
        result.update({key: run[key] for key in ("bundle_contract", "action_register", "visual_charts")})
    if "diagram_tool" in run:
        result["diagram_tool"] = run["diagram_tool"]
    return result


def safe_path(directory: Path, relative: str) -> Path:
    if (
        not isinstance(relative, str)
        or not relative.strip()
        or "\\" in relative
        or any(character in relative for character in "*?[]\x00")
        or ":" in relative.split("/")[0]
        or Path(relative).is_absolute()
        or any(part in ("", "..", ".") or part.startswith("assessment-step-") for part in relative.split("/"))
        or relative in ("00-session-state.json", "_meta/00-session-state.json")
    ):
        raise ValueError("Assessment path is unsafe or uses the reserved assessment-step-* namespace")
    from .project_paths import contained_relative_path

    return contained_relative_path(directory, relative)


def _receipt(value: object) -> None:
    if (
        not isinstance(value, dict)
        or set(value) != {"owner", "request_id", "approved"}
        or value["approved"] is not True
        or not all(isinstance(value[key], str) and value[key].strip() for key in ("owner", "request_id"))
    ):
        raise ValueError("Actual upfront owner/correlation approval receipt required; decline/cancel never approves")


def validate_scope(request: dict, *, require_approval: bool = True) -> None:
    allowed = {
        "scenario",
        "source",
        "scope",
        "reporting",
        "workload_context",
        "receipt",
        "review_links",
        "expected_revision",
        "action_register",
        "visual_charts",
        "diagram_tool",
    }
    if not isinstance(request, dict) or set(request) - allowed:
        raise ValueError("Unknown assessment request fields")
    if "workload_context" in request:
        _validate_workload_context(request["workload_context"])
    if request.get("scenario") not in ("evidence_only", "requirements_led"):
        raise ValueError("Assessment scenario must be evidence_only or requirements_led")
    if request.get("source") not in ("iac", "azure", "combined"):
        raise ValueError("Assessment source must be iac, azure or combined")
    if "action_register" in request and (
        type(request["action_register"]) is not bool
        or (request["source"] in ("azure", "combined") and request["action_register"] is not True)
    ):
        raise ValueError("action_register must be boolean; Azure/combined register export cannot be disabled")
    if "visual_charts" in request and type(request["visual_charts"]) is not bool:
        raise ValueError("visual_charts must be boolean")
    if "diagram_tool" in request and request["diagram_tool"] not in ("python", "mermaid"):
        raise ValueError("diagram_tool must be python or mermaid")
    receipt = request.get("receipt")
    pending = receipt is None or (
        isinstance(receipt, dict) and (receipt.get("approved") is None or receipt.get("approved") is False)
    )
    if not require_approval and pending:
        if receipt is not None and (
            set(receipt) - {"owner", "request_id", "approved"}
            or any(
                not isinstance(receipt[key], str) or not receipt[key].strip()
                for key in ("owner", "request_id")
                if key in receipt
            )
        ):
            raise ValueError("Malformed pending assessment receipt")
    else:
        _receipt(receipt)
    scope = request.get("scope")
    if (
        not isinstance(scope, dict)
        or {"categories", "iac_paths", "azure_scopes"} - set(scope)
        or set(scope) - {"categories", "iac_paths", "azure_scopes", "rg_attribution"}
    ):
        raise ValueError("Explicit categories, iac_paths and azure_scopes required")
    categories = scope["categories"]
    if (
        not isinstance(categories, list)
        or not categories
        or any(category not in CATEGORIES for category in categories)
        or len(categories) != len(set(categories))
    ):
        raise ValueError("Invalid or duplicate permitted evidence categories")
    for key in ("iac_paths", "azure_scopes"):
        if not isinstance(scope[key], list) or any(not isinstance(item, str) or not item for item in scope[key]):
            raise ValueError("Evidence scopes must be explicit string arrays")
    has_iac = request["source"] in ("iac", "combined")
    has_azure = request["source"] in ("azure", "combined")
    if bool(scope["iac_paths"]) != has_iac or bool(scope["azure_scopes"]) != has_azure:
        raise ValueError("Evidence scopes do not match selected source")
    for relative in scope["iac_paths"]:
        safe_path(workspace_root_for(), relative)
    if scope["azure_scopes"]:
        validate_billing_scopes(scope["azure_scopes"])
    if "rg_attribution" in scope:
        rg_attr = scope["rg_attribution"]
        rg_keys = {"workload_rgs", "shared_rgs", "excluded_rgs"}
        rg_pattern = re.compile(
            r"^(?:/subscriptions/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}/resourceGroups/)?[A-Za-z0-9_.()-]{1,90}$"
        )
        if not has_azure or not isinstance(rg_attr, dict) or set(rg_attr) - rg_keys:
            raise ValueError("rg_attribution requires Azure scopes and only workload_rgs, shared_rgs or excluded_rgs")
        approved_subs = {item.split("/")[2].lower() for item in scope["azure_scopes"]}
        explicit_rg_scopes = {
            f"/subscriptions/{item.split('/')[2].lower()}/resourcegroups/{item.split('/')[4].lower()}"
            for item in scope["azure_scopes"]
            if "/resourcegroups/" in item.lower()
        }
        seen_expanded: set[str] = set()
        excluded_expanded: set[str] = set()
        for bucket in ("workload_rgs", "shared_rgs", "excluded_rgs"):
            entries = rg_attr.get(bucket, [])
            if not isinstance(entries, list) or any(
                not isinstance(entry, str) or not rg_pattern.fullmatch(entry) for entry in entries
            ):
                raise ValueError(f"Invalid {bucket} entries in rg_attribution")
            for entry in entries:
                if entry.lower().startswith("/subscriptions/"):
                    parts = entry.split("/")
                    sub_low = parts[2].lower()
                    rg_low = parts[4].lower()
                    if sub_low not in approved_subs:
                        raise ValueError("rg_attribution entry references an unapproved subscription")
                    expanded = {f"/subscriptions/{sub_low}/resourcegroups/{rg_low}"}
                else:
                    expanded = {f"/subscriptions/{sub_low}/resourcegroups/{entry.lower()}" for sub_low in approved_subs}
                if seen_expanded & expanded:
                    raise ValueError("rg_attribution buckets must contain unique, pairwise-disjoint resource groups")
                seen_expanded.update(expanded)
                if bucket == "excluded_rgs":
                    excluded_expanded.update(expanded)
        if explicit_rg_scopes & excluded_expanded:
            raise ValueError("Explicitly authorized resource-group scope cannot be listed in excluded_rgs")
    reporting = request.get("reporting")
    if (
        not isinstance(reporting, dict)
        or {"as_of", "periods", "currency"} - set(reporting)
        or set(reporting) - {"as_of", "periods", "currency", "cost_type", "metric", "group_by"}
    ):
        raise ValueError("Reporting requires explicit as_of, periods and currency (null if unknown)")
    if not isinstance(reporting["as_of"], str) or not re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)", reporting["as_of"]
    ):
        raise ValueError(
            "Reporting as_of requires a timezone-qualified ISO timestamp with at most millisecond precision"
        )
    as_of = datetime.fromisoformat(reporting["as_of"])
    if as_of.tzinfo is None:
        raise ValueError("Reporting as_of requires a timezone")
    if as_of > datetime.now(UTC):
        raise ValueError("Reporting as_of cannot be a future evidence timestamp")
    if reporting["currency"] is not None and not re.fullmatch(r"[A-Z]{3}", reporting["currency"]):
        raise ValueError("Reporting currency must be an ISO currency or null")
    if reporting.get("cost_type", "ActualCost") not in ("ActualCost", "AmortizedCost"):
        raise ValueError("Reporting cost_type must be ActualCost or AmortizedCost")
    if reporting.get("metric", "PreTaxCost") not in ("PreTaxCost", "Cost"):
        raise ValueError("Reporting metric must be PreTaxCost or Cost")
    grouping = reporting.get("group_by", ["ServiceName", "ResourceId"])
    if (
        not isinstance(grouping, list)
        or len(grouping) > 2
        or any(value not in GROUP_BY for value in grouping)
        or len(grouping) != len(set(grouping))
    ):
        raise ValueError("Reporting group_by must contain unique supported cost dimensions (at most two)")
    periods = reporting["periods"]
    if not isinstance(periods, list) or not 1 <= len(periods) <= 12:
        raise ValueError("At least one explicit reporting period is required")
    ids = set()
    for period in periods:
        if (
            not isinstance(period, dict)
            or {"id", "from", "to"} - set(period)
            or set(period) - {"id", "kind", "from", "to"}
            or not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", period.get("id", ""))
        ):
            raise ValueError("Period requires id, from and to")
        if period["id"] in ids:
            raise ValueError("Duplicate reporting period")
        ids.add(period["id"])
    for period in cost_periods(reporting):
        begin, end = (datetime.fromisoformat(period[key]) for key in ("from", "to"))
        if (
            begin > end
            or end - begin >= timedelta(days=92)
            or begin < as_of - timedelta(days=92)
            or begin.astimezone(UTC).time().isoformat() != "00:00:00"
        ):
            raise ValueError("Cost periods must begin at UTC day boundaries within the bounded 92-day window")
        if period["kind"] == "forecast":
            if end > as_of + timedelta(days=92):
                raise ValueError("Forecast period exceeds captured as_of horizon")
        elif end > as_of:
            raise ValueError("Historical reporting period cannot end after captured as_of")
        begin = begin.astimezone(UTC)
        next_month = datetime(begin.year + (begin.month == 12), begin.month % 12 + 1, 1, tzinfo=UTC)
        if period["kind"] == "closed_month" and (begin.day != 1 or end != next_month - timedelta(milliseconds=1)):
            raise ValueError("closed_month requires exact calendar-month boundaries")
        if period["kind"] == "month_to_date" and (begin.day != 1 or end >= next_month):
            raise ValueError("month_to_date must remain inside its calendar month")


def cost_periods(reporting: dict) -> list[dict]:
    result = []
    for period in reporting["periods"]:
        kind = period.get("kind", "custom")
        if kind not in ("closed_month", "month_to_date", "custom", "forecast"):
            raise ValueError("Unsupported reporting period kind")
        bounds = {}
        for key in ("from", "to"):
            value = period[key]
            if isinstance(value, str) and re.fullmatch(r"\d{4}-\d\d-\d\d", value):
                date.fromisoformat(value)
                value += "T00:00:00.000Z" if key == "from" else "T23:59:59.999Z"
            if not isinstance(value, str) or not re.fullmatch(
                r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)", value
            ):
                raise ValueError("Period bounds require ISO dates or timezone-qualified millisecond timestamps")
            bounds[key] = value
        result.append({"id": period["id"], "kind": kind, **bounds})
    return result


def cost_plan(run: dict) -> dict:
    reporting = run["reporting"]
    return {
        "as_of": reporting["as_of"],
        "scopes": run["scope"]["azure_scopes"],
        "periods": cost_periods(reporting),
        "cost_type": reporting.get("cost_type", "ActualCost"),
        "metric": reporting.get("metric", "PreTaxCost"),
        "group_by": reporting.get("group_by", ["ServiceName", "ResourceId"]),
        **({"expected_currency": reporting["currency"]} if reporting["currency"] is not None else {}),
    }


def validate_billing_scopes(scopes: list[str]) -> None:
    root = workspace_root_for()
    helper = resolve_plugin_asset("tools/scripts/assessment-cost.mjs", root).resolve().as_uri()
    checked = subprocess.run(
        [
            "node",
            "--input-type=module",
            "--eval",
            "const {validateScopes}=await import(process.argv[1]);validateScopes(JSON.parse(process.argv[2]));",
            helper,
            json.dumps(scopes),
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if checked.returncode:
        raise ValueError(f"Assessment billing scope validation failed: {checked.stderr.strip()}")


def validate_state(data: dict) -> None:
    active = enabled(data)
    run = data.get("assessment_run")
    if not active:
        if "assessment_run" in data:
            raise ValueError("Assessment run requires explicit assessment workflow mode")
        return
    if not isinstance(run, dict) or run.get("schema_version") != "assessment-run-v1":
        raise ValueError("Assessment workflow requires assessment-run-v1 state; no numeric fallback")
    required = {
        "schema_version",
        "scenario",
        "source",
        "scope",
        "reporting",
        "receipt",
        "phase",
        "status",
        "completed_phases",
        "scope_digest",
        "review_links",
        "frozen_inputs",
        "coverage",
        "started_at",
    }
    if required - set(run) or set(run) - required - {
        "workload_context",
        "acceptance",
        "accepted_at",
        "reviews",
        "bundle_contract",
        "action_register",
        "visual_charts",
        "diagram_tool",
        "bundle_adoption_receipt",
    }:
        raise ValueError("Invalid assessment-run-v1 fields")
    if run["coverage"] not in ("complete", "partial", "not_assessed") or not all(
        isinstance(run[key], dict) for key in ("review_links", "frozen_inputs")
    ):
        raise ValueError("Invalid assessment coverage or binding maps")
    scope_check = {key: run[key] for key in ("scenario", "source", "scope", "reporting", "receipt")}
    if "workload_context" in run:
        scope_check["workload_context"] = run["workload_context"]
    if "diagram_tool" in run:
        scope_check["diagram_tool"] = run["diagram_tool"]
    validate_scope(scope_check)
    graph = profile()
    bundle_contract(run, graph)
    required_outputs(run, graph)
    phases = route(run, graph)
    if run.get("phase") not in phases or run.get("completed_phases") != phases[: phases.index(run["phase"])]:
        raise ValueError("Assessment phase/predecessors differ from graph route")
    if run.get("status") != ("accepted" if run["phase"] == graph["terminal"] else "in_progress"):
        raise ValueError("Assessment status does not match phase")
    from .practical import digest

    if run.get("scope_digest") != digest(scope_projection(run)):
        raise ValueError("Assessment authorized scope digest changed")
    if run["status"] == "accepted":
        _receipt(run.get("acceptance"))
        if run["acceptance"]["request_id"] in {
            run["receipt"]["request_id"],
            run.get("bundle_adoption_receipt", {}).get("request_id"),
        }:
            raise ValueError("Final acceptance requires a distinct actual owner response")
    if "bundle_adoption_receipt" in run:
        _receipt(run["bundle_adoption_receipt"])
    for relative, sha in run.get("frozen_inputs", {}).items():
        safe_path(project_dir(data["project"]), relative)
        if not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha):
            raise ValueError("Invalid assessment frozen input digest")
    for lens, linkage in run.get("review_links", {}).items():
        if lens not in LENSES or not isinstance(linkage, dict):
            raise ValueError("Invalid assessment review-cycle linkage")
        cycle = data.get("decisions", {}).get("review_cycles", {}).get(linkage.get("cycle_id"))
        if not cycle or cycle["lens"] != lens or cycle["step"] != "2":
            raise ValueError("Assessment linkage must preserve its original Step 2 artifact/lens cycle")
        if (
            linkage.get("artifact") != graph["reviews"][lens]["artifact"]
            or linkage.get("original_artifact") != cycle["artifact"]
        ):
            raise ValueError("Assessment alias differs from the original/current report identities")
        safe_path(project_dir(data["project"]), linkage["artifact"])


def _watch(data: dict, path: Path) -> str:
    revision = file_revision(path)
    if not path.is_file() or path.stat().st_size == 0:
        raise ValueError(f"Required assessment artifact missing or empty: {path.name}")
    if hasattr(data, "input_revisions"):
        if path in data.input_revisions and data.input_revisions[path] != revision:
            raise ValueError("Assessment input changed during readiness validation")
        data.input_revisions.setdefault(path, revision)
    return revision


def _node_check(root: Path, script: str, *arguments: str) -> str:
    checked = subprocess.run(
        ["node", str(resolve_plugin_asset(f"tools/scripts/{script}", root).resolve()), *arguments],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if checked.returncode:
        raise ValueError(f"{script} failed: {checked.stdout.strip()} {checked.stderr.strip()}")
    return checked.stdout


def validate_register_export(directory: Path, data: dict, path: Path) -> dict:
    root = workspace_root_for()
    assets_root = plugin_assets_root_for(root)
    for dependency in (
        "tools/scripts/assessment-action-register.mjs",
        "tools/schemas/assessment-action-register.schema.json",
    ):
        _watch(data, resolve_plugin_asset(dependency, root))
    checked = json.loads(
        _node_check(
            root,
            "assessment-action-register.mjs",
            "validate-export",
            "--input",
            str(path),
            "--root",
            str(directory),
            "--as-of",
            datetime.now(UTC).isoformat(timespec="milliseconds"),
        )
    )
    if checked.get("valid") is not True or not isinstance(checked.get("receipt"), dict):
        raise ValueError("Action register export validation returned no verified receipt")
    receipt = checked["receipt"]
    revisions = {}
    for relative, expected in receipt["evidence_hashes"].items():
        source = safe_path(directory, relative)
        revisions[relative] = _watch(data, source)
        if revisions[relative] != expected:
            raise ValueError("Action register Finance/source bytes changed during export validation")
    output_hashes = receipt.get("output_hashes") if isinstance(receipt.get("output_hashes"), dict) else {}
    if "readback" in output_hashes:
        readback_rel = "_meta/action-register-workbook-readback.json"
        readback_path = safe_path(directory, readback_rel)
        revisions[readback_rel] = _watch(data, readback_path)
        if revisions[readback_rel] != output_hashes["readback"]:
            raise ValueError("Action register workbook read-back bytes changed during export validation")
    closure_path = (assets_root / "server/data/register-tool-closure.json").resolve()
    has_packaged_closure = closure_path.is_file()
    if has_packaged_closure:
        _watch(data, closure_path)
        closure_doc = json.loads(closure_path.read_text(encoding="utf-8"))
        closure_files = closure_doc.get("files") if isinstance(closure_doc, dict) else None
        if closure_doc.get("contract") != "register-tool-closure-v1" or not isinstance(closure_files, dict) or not closure_files:
            raise ValueError("Invalid register-tool-closure.json contract")
        verified_closure_hashes: dict[str, str] = {}
        for rel_key, expected_sha in closure_files.items():
            dep_path = _resolve_register_tool_path(assets_root, rel_key)
            actual_sha = _watch(data, dep_path)
            if actual_sha != expected_sha:
                raise ValueError(f"Action register packaged closure tampered: {rel_key}")
            verified_closure_hashes[rel_key] = actual_sha

    compat_path = resolve_plugin_asset("tools/registry/register-tool-compatibility.json", root)
    compat_snapshots: list[dict] = []
    if compat_path.is_file():
        _watch(data, compat_path)
        compat_doc = json.loads(compat_path.read_text(encoding="utf-8"))
        if compat_doc.get("contract") == "register-tool-compatibility-v1":
            compat_snapshots = [
                entry["tool_hashes"]
                for entry in compat_doc.get("compatible_tool_snapshots", [])
                if isinstance(entry, dict) and isinstance(entry.get("tool_hashes"), dict)
            ]

    if receipt["tool_hashes"] in compat_snapshots:
        if not has_packaged_closure:
            # Repo mode: also watch current repo tool files so live edits during validation are caught.
            for relative in TOOL_WATCH_REPO_FILES:
                dep = resolve_plugin_asset(relative, root)
                if dep.is_file():
                    _watch(data, dep)
        return revisions

    current_tool_hashes: dict[str, str] = {}
    for relative in receipt["tool_hashes"]:
        source = _resolve_register_tool_path(assets_root, relative)
        current_tool_hashes[relative] = _watch(data, source)
    if receipt["tool_hashes"] != current_tool_hashes:
        raise ValueError("Action register validator bytes changed during export validation")
    return revisions


TOOL_WATCH_REPO_FILES = (
    "tools/scripts/assessment-action-register.mjs",
    "tools/scripts/render-assessment-action-register.py",
    "tools/scripts/assessment-cost.mjs",
    "tools/scripts/cost-estimate.mjs",
    "tools/scripts/_lib/ajv-validator.mjs",
    "tools/scripts/_lib/json.mjs",
    "tools/scripts/_lib/project-paths.mjs",
    "tools/scripts/_lib/pricing-evidence.mjs",
    "tools/schemas/assessment-action-register.schema.json",
    "tools/schemas/assessment-cost.schema.json",
    "tools/schemas/cost-estimate.schema.json",
)


def _resolve_register_tool_path(assets_root: Path, relative: str) -> Path:
    if (
        not isinstance(relative, str)
        or not relative.strip()
        or "\\" in relative
        or Path(relative).is_absolute()
    ):
        raise ValueError("Action register validator dependency escapes tool scope")
    # Packaged plugin layout: server/{scripts,chunks,python,schemas} (and legacy ../schemas/*).
    server_root = (assets_root / "server").resolve()
    if server_root.is_dir():
        packaged_candidates: list[Path] = []
        if relative.startswith(("scripts/", "chunks/", "python/", "schemas/")):
            packaged_candidates.append(server_root / relative)
        if relative.endswith(".py"):
            packaged_candidates.append(server_root / "python" / Path(relative).name)
        packaged_candidates.append(server_root / "scripts" / relative)
        for cand in packaged_candidates:
            resolved = cand.resolve()
            if not resolved.is_relative_to(server_root):
                raise ValueError("Action register validator dependency escapes tool scope")
            if resolved.is_file():
                return resolved
    # Repo layout: tools/scripts (including ../schemas/*).
    tools_root = (assets_root / "tools").resolve()
    source = (assets_root / "tools/scripts" / relative).resolve()
    if not source.is_relative_to(tools_root):
        raise ValueError("Action register validator dependency escapes tool scope")
    return source


def check_outputs(project: str, data: dict, phase: str, graph: dict) -> dict:
    run = data["assessment_run"]
    directory = project_dir(project)
    paths = output_paths(run, graph, phase)
    revisions = {relative: _watch(data, safe_path(directory, relative)) for relative in paths}
    for relative in paths:
        path = safe_path(directory, relative)
        if path.suffix == ".json":
            document = json.loads(path.read_text(encoding="utf-8"))
            if relative == "contracts/assessment-evidence.json":
                validate_evidence(document, run)
                run["coverage"] = document["coverage"]
            if relative == "contracts/assessment-action-register.json":
                if (
                    document.get("project") != project
                    or document.get("source") != run["source"]
                    or document.get("scopes") != run["scope"]["azure_scopes"]
                    or document.get("as_of") != run["reporting"]["as_of"]
                ):
                    raise ValueError("Action register project/source/scopes/as_of differ from authorized assessment")
                revisions.update(validate_register_export(directory, data, path))
                for reference in document["evidence_refs"]:
                    if reference["kind"] == "cost":
                        imported = safe_path(directory, reference["path"])
                        revisions[reference["path"]] = _watch(data, imported)
                        revisions.update(validate_cost_report(directory, data, imported, run))
            if relative == "contracts/03-cost-management.json":
                revisions.update(validate_cost_report(directory, data, path, run))
            if relative == "_meta/waf-scores.json":
                validate_waf_scores_document(document, project, run["reporting"]["as_of"])
        if path.suffix == ".png":
            raw = path.read_bytes()
            if len(raw) < 33 or raw[:8] != b"\x89PNG\r\n\x1a\n" or raw[12:16] != b"IHDR":
                raise ValueError("Assessment PNG signature/IHDR invalid")
            if not all(struct.unpack(">II", raw[16:24])):
                raise ValueError("Assessment PNG dimensions must be nonzero")
        if path.suffix == ".svg":
            svg = ET.fromstring(path.read_text(encoding="utf-8"))
            if svg.tag != "{http://www.w3.org/2000/svg}svg" or not list(svg):
                raise ValueError("Assessment SVG must be a nonempty SVG document")
        if path.suffix == ".mmd":
            mmd_text = path.read_text(encoding="utf-8")
            if "```" in mmd_text:
                raise ValueError("Assessment Mermaid (.mmd) must contain raw Mermaid syntax without markdown fences")
            stripped_lines = [
                ln.strip()
                for ln in mmd_text.splitlines()
                if ln.strip() and not ln.strip().startswith("%%")
            ]
            if not stripped_lines or not re.match(
                r"^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|C4\w+|architecture(?:-beta)?)\b",
                stripped_lines[0],
            ):
                raise ValueError("Assessment Mermaid (.mmd) missing valid diagram header")
            if re.search(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b", mmd_text):
                raise ValueError("Assessment Mermaid (.mmd) exposes full 36-char GUID")
            if re.search(r"(?i)(?:bearer\s+[A-Za-z0-9._~+/-]+=*|sig=[A-Za-z0-9%/+=]+|password\s*=\s*\S+|accountkey\s*=\s*\S+)", mmd_text):
                raise ValueError("Assessment Mermaid (.mmd) contains secret-like text")
    return revisions


def validate_waf_scores_document(document: dict, project: str, expected_as_of: str) -> None:
    expected_pillars = {
        "Security",
        "Reliability",
        "Performance Efficiency",
        "Cost Optimization",
        "Operational Excellence",
    }
    if (
        not isinstance(document, dict)
        or set(document) != {"schema_version", "project", "as_of", "pillars"}
        or document.get("schema_version") != "assessment-waf-scores-v1"
    ):
        raise ValueError("Invalid _meta/waf-scores.json schema")
    if document.get("project") != project or document.get("as_of") != expected_as_of:
        raise ValueError("WAF scores project/as_of differ from authorized assessment")
    pillars = document.get("pillars")
    if not isinstance(pillars, list) or len(pillars) != 5:
        raise ValueError("Invalid _meta/waf-scores.json pillars list")
    required_entry_keys = {
        "pillar",
        "status",
        "score",
        "confidence",
        "passed_checks",
        "risk_checks",
        "intentional_tradeoff_checks",
        "unknown_checks",
    }
    seen_pillars: set[str] = set()
    for entry in pillars:
        if (
            not isinstance(entry, dict)
            or required_entry_keys - set(entry)
            or set(entry) - (required_entry_keys | {"notes"})
        ):
            raise ValueError("Invalid WAF pillar score entry shape")
        name = entry["pillar"]
        if name not in expected_pillars or name in seen_pillars:
            raise ValueError(f"Duplicate or unknown WAF pillar in _meta/waf-scores.json: {name}")
        seen_pillars.add(name)
        if entry["status"] not in ("scored", "not_assessed") or entry["confidence"] not in ("High", "Medium", "Low"):
            raise ValueError("Invalid WAF pillar status or confidence enum")
        if "notes" in entry and (not isinstance(entry["notes"], str) or len(entry["notes"]) > 500):
            raise ValueError("Invalid WAF pillar notes")
        counts = []
        for count_key in ("passed_checks", "risk_checks", "intentional_tradeoff_checks", "unknown_checks"):
            val = entry[count_key]
            if type(val) is not int or not (0 <= val <= 1000):
                raise ValueError(f"Invalid integer check count for {count_key}")
            counts.append(val)
        obs = counts[0] + counts[1] + counts[2]
        score = entry["score"]
        if entry["status"] == "scored":
            if obs < 2 or type(score) is bool or not isinstance(score, (int, float)) or not (0 <= float(score) <= 10):
                raise ValueError("Scored WAF pillar requires >= 2 observed checks and score in [0, 10]")
        elif score is not None:
            raise ValueError("not_assessed WAF pillar cannot carry a numeric score")


def validate_cost_report(directory: Path, data: dict, path: Path, run: dict) -> dict:
    document = json.loads(path.read_text(encoding="utf-8"))
    validate_cost_scope(document, run)
    if hasattr(data, "input_revisions"):
        for dependency in ("tools/scripts/assessment-cost.mjs", "tools/schemas/assessment-cost.schema.json"):
            _watch(data, resolve_plugin_asset(dependency))
    _node_check(
        workspace_root_for(),
        "assessment-cost.mjs",
        "validate",
        "--input",
        str(path),
        "--as-of",
        datetime.now(UTC).isoformat(timespec="milliseconds"),
        "--root",
        str(directory),
        *[argument for scope in run["scope"]["azure_scopes"] for argument in ("--scope", scope)],
        *(["--approved-plan", json.dumps(cost_plan(run))] if run["scope"]["azure_scopes"] else []),
    )
    revisions = {}
    for item in [*document.get("evidence", []), *document.get("estimates", []), *document.get("opportunities", [])]:
        provenance = item.get("provenance")
        if provenance:
            source = safe_path(directory, provenance["path"])
            relative = source.relative_to(directory).as_posix()
            revisions[relative] = _watch(data, source)
            if revisions[relative] != provenance["sha256"]:
                raise ValueError("Cost source bytes changed during readiness validation")
    return revisions


def validate_cost_scope(document: dict, run: dict) -> None:
    if document.get("scopes") != run["scope"]["azure_scopes"] or document.get("as_of") != run["reporting"]["as_of"]:
        raise ValueError("Cost report scope/as_of differs from authorized assessment reporting")
    if document.get("periods") != cost_periods(run["reporting"]):
        raise ValueError("Cost report periods differ from authorized reporting")
    for item in document.get("evidence", []):
        if item.get("provenance") and "billing" not in run["scope"]["categories"]:
            raise ValueError("Actual billing evidence was not authorized")
    if document.get("opportunities") and not set(run["scope"]["categories"]) & {"utilization", "operations"}:
        raise ValueError("Cost opportunities require authorized utilization/operations evidence")


def validate_evidence(document: dict, run: dict) -> None:
    if (
        not isinstance(document, dict)
        or set(document) != {"coverage", "checks"}
        or document["coverage"] not in ("complete", "partial", "not_assessed")
        or not isinstance(document["checks"], list)
        or not document["checks"]
    ):
        raise ValueError("Assessment evidence requires coverage and explicit checks")
    allowed = run["scope"]["iac_paths"] + run["scope"]["azure_scopes"]
    for check in document["checks"]:
        if (
            not isinstance(check, dict)
            or set(check) != {"category", "scope", "status", "evidence"}
            or check["category"] not in run["scope"]["categories"]
            or check["scope"] not in allowed
            or check["status"] not in ("observed", "declared", "inferred", "unknown", "denied", "not_applicable")
            or not isinstance(check["evidence"], str)
            or not check["evidence"].strip()
        ):
            raise ValueError("Assessment evidence check exceeds authorized scope or lacks truthful provenance")
    if document["coverage"] == "complete" and any(
        check["status"] in ("unknown", "denied") for check in document["checks"]
    ):
        raise ValueError("Denied/unknown evidence cannot be labelled complete")


def review_artifact(run: dict, lens: str, graph: dict) -> str:
    return graph["reviews"][lens]["artifact"]


def review_key(data: dict, request: dict) -> str:
    from .practical import cycle_identity

    run = data["assessment_run"]
    lens = request.get("review_focus")
    graph = profile()
    if (
        lens not in LENSES
        or request.get("artifact_type") != LENSES[lens]
        or request.get("step") != "2"
        or request.get("pass_number") != 1
        or request.get("artifact_path") != f"agent-output/{data['project']}/{review_artifact(run, lens, graph)}"
    ):
        raise ValueError("Assessment reviews must retain exact Step 2 artifact/lens identity and bound report path")
    linkage = run.get("review_links", {}).get(lens)
    return linkage["cycle_id"] if linkage else cycle_identity(request)


def check_frozen(project: str, data: dict) -> None:
    run = data["assessment_run"]
    if not run.get("frozen_inputs"):
        raise ValueError("Assessment bundle has not been frozen")
    graph = profile()
    expected = {}
    phases = route(run, graph)
    for phase in phases[: phases.index("review")]:
        expected.update(check_outputs(project, data, phase, graph))
    if set(expected) != set(run["frozen_inputs"]):
        raise ValueError("Assessment frozen inputs omit required bundle/source artifacts")
    for relative, revision in run["frozen_inputs"].items():
        if _watch(data, safe_path(project_dir(project), relative)) != revision:
            raise ValueError("Assessment frozen inputs are stale; bounded closure/review required")


def check_reviews(project: str, data: dict, graph: dict) -> list[dict]:
    check_frozen(project, data)
    run = data["assessment_run"]
    root = workspace_root_for()
    directory = project_dir(project)
    result = []
    cycles = data.get("decisions", {}).get("review_cycles", {})
    for lens in graph["reviews"]:
        artifact = review_artifact(run, lens, graph)
        linkage = run.get("review_links", {}).get(lens)
        matches = (
            [(linkage["cycle_id"], cycles[linkage["cycle_id"]])]
            if linkage
            else [
                (key, cycle)
                for key, cycle in cycles.items()
                if cycle["step"] == "2"
                and cycle["lens"] == lens
                and cycle["artifact"] == f"agent-output/{project}/{artifact}"
            ]
        )
        if len(matches) != 1:
            raise ValueError(f"Missing or ambiguous attributed assessment review cycle: {lens}")
        key, cycle = matches[0]
        relative = cycle.get("current_path") or (Path(cycle["canonical_path"]).name if linkage else None)
        if not relative:
            raise ValueError(f"Assessment review has no actual selected result: {lens}")
        from .project_paths import resolve_review_path

        sidecar = resolve_review_path(directory, relative)
        safe_path(directory, sidecar.relative_to(directory).as_posix())
        _watch(data, sidecar)
        review = json.loads(sidecar.read_text(encoding="utf-8"))
        # Same rule as complete_step: once the closure pass is spent, only must_fix or BLOCKED blocks.
        closure = relative != Path(cycle["canonical_path"]).name and int(cycle.get("calls", 0)) >= 2
        accepted = {"APPROVED", "NEEDS_REVISION"} if closure else {"APPROVED"}
        execution = review.get("review_execution", {})
        attempts = [
            item
            for item in data.get("review_attempts", [])
            if item.get("cycle_id") == key and item["id"] == execution.get("request_id")
        ]
        if (
            not attempts
            or attempts[-1].get("outcome") != "completed"
            or attempts[-1].get("review_output") != "nonempty"
        ):
            raise ValueError("Assessment reviewer output is not an actual attributed completed invocation")
        if (
            review.get("review_focus") != lens
            or review.get("artifact_type") != LENSES[lens]
            or review.get("must_fix_count") != 0
            or review.get("overall_assessment") not in accepted
            or any(item.get("severity") == "must_fix" for item in review.get("findings", []))
            or review.get("challenged_artifact") != cycle.get("current_artifact", cycle["artifact"])
        ):
            raise ValueError("Assessment review identity is invalid or has unresolved reviewer must-fix findings")
        old_artifact = root / cycle.get("current_artifact", cycle["artifact"])
        if file_revision(old_artifact) != file_revision(safe_path(directory, artifact)):
            raise ValueError("Aliased assessment report differs from preserved original reviewed bytes")
        supporting = {item["path"]: item["sha256"] for item in review.get("supporting_inputs", [])}
        primary = f"agent-output/{project}/{artifact}"
        for relative, sha in run["frozen_inputs"].items():
            expected = f"agent-output/{project}/{relative}"
            aliased = [
                alias["original_artifact"]
                for alias in run.get("review_links", {}).values()
                if alias["artifact"] == relative and file_revision(root / alias["original_artifact"]) == sha
            ]
            frozen = supporting.get(expected) == sha or any(supporting.get(alias) == sha for alias in aliased)
            if expected != primary and not frozen:
                raise ValueError("Assessment review must freeze every supporting bundle input")
        _node_check(root, "validate-challenger-findings.mjs", "--path", str(sidecar), "--verify-cache")
        if hasattr(data, "input_revisions"):
            for item in review.get("supporting_inputs", []):
                path = root / item["path"]
                _watch(data, path)
            for relative in (
                ".github/skills/apex-azure-defaults/references/one-shot-review.md",
                ".github/skills/apex-azure-defaults/references/adversarial-checklists.md",
                ".github/skills/apex-azure-defaults/references/adversarial-review-protocol.md",
                "tools/scripts/validate-challenger-findings.mjs",
            ):
                path = resolve_plugin_asset(relative, root)
                _watch(data, path)
        result.append(
            {
                "lens": lens,
                "cycle_id": key,
                "path": str(sidecar.relative_to(directory)),
                "sha256": file_revision(sidecar),
            }
        )
    return result


def readiness(project: str, data: dict) -> dict:
    try:
        validate_state(data)
        graph = profile()
        if hasattr(data, "input_revisions"):
            graph_path = resolve_plugin_asset(".github/skills/apex-workflow-engine/templates/workflow-graph.json")
            _watch(data, graph_path)
        for phase in route(data["assessment_run"], graph):
            check_outputs(project, data, phase, graph)
        reviews = check_reviews(project, data, graph)
        return {"status": "ready", "reviews": reviews, "coverage": data["assessment_run"].get("coverage")}
    except (ValueError, OSError, KeyError, ET.ParseError) as error:
        return {"status": "blocked", "error": str(error)}


def adoption_links(project: str, data: dict, request: dict, graph: dict) -> tuple[dict, list[dict]]:
    cycles = data.get("decisions", {}).get("review_cycles", {})
    supplied = request.get("review_links", {})
    if not isinstance(supplied, dict) or set(supplied) - set(LENSES):
        raise ValueError("Adoption review_links must name existing required lenses")
    links, report = {}, []
    if any(
        item["step"] == "2" and item["kind"] in ("invocation", "empty-output-retry") and not item.get("cycle_id")
        for item in data.get("review_attempts", [])
    ):
        raise ValueError("Unattributed historical review calls require explicit reconciliation before adoption")
    for lens in LENSES:
        relevant = [(key, cycle) for key, cycle in cycles.items() if cycle["step"] == "2" and cycle["lens"] == lens]
        chosen = supplied.get(lens)
        if relevant and (chosen is None or chosen not in dict(relevant)):
            raise ValueError("Explicit unambiguous original cycle_id linkage required; no fresh allowance on adoption")
        if chosen is None:
            continue
        if chosen not in dict(relevant):
            raise ValueError("Unknown adoption cycle identity")
        cycle = cycles[chosen]
        from .practical import cycle_identity, legacy_cycle_identity

        cycle_req = {
            "step": cycle["step"],
            "artifact_path": cycle["artifact"],
            "review_focus": cycle["lens"],
            "pass_number": cycle.get("pass_number"),
        }
        if chosen not in (cycle_identity(cycle_req), legacy_cycle_identity(cycle_req)) or cycle.get("pass_number") != 1:
            raise ValueError("Adoption linkage conflicts with the original recorded cycle identity/pass")
        artifact = graph["reviews"][lens]["artifact"]
        safe_path(project_dir(project), artifact)
        links[lens] = {
            "cycle_id": chosen,
            "artifact": artifact,
            "original_artifact": cycle["artifact"],
            "original_projection": cycle["projection"],
            "linked_at": _iso_now(),
        }
        from .project_paths import resolve_review_path

        selected = cycle.get("current_path")
        freshness = "missing"
        if selected:
            try:
                _node_check(
                    workspace_root_for(),
                    "validate-challenger-findings.mjs",
                    "--path",
                    str(resolve_review_path(project, selected)),
                    "--verify-cache",
                )
                freshness = "current"
            except ValueError:
                freshness = "stale_or_invalid"
        report.append(
            {
                "cycle_id": chosen,
                "original_artifact": cycle["artifact"],
                "artifact": artifact,
                "lens": lens,
                "calls": cycle["calls"],
                "max_calls": cycle["max_calls"],
                "remaining": cycle["max_calls"] - cycle["calls"],
                "freshness": freshness,
            }
        )
    return links, report


def historical_cycles(project: str, data: dict) -> list[dict]:
    from .project_paths import resolve_review_path

    report = []
    for key, cycle in data.get("decisions", {}).get("review_cycles", {}).items():
        selected = cycle.get("current_path") or Path(cycle["canonical_path"]).name
        path = resolve_review_path(project, selected)
        freshness = "missing"
        if path.is_file():
            try:
                _node_check(
                    workspace_root_for(), "validate-challenger-findings.mjs", "--path", str(path), "--verify-cache"
                )
                freshness = "current"
            except ValueError:
                freshness = "stale_or_invalid"
        report.append(
            {
                "cycle_id": key,
                "step": cycle["step"],
                "original_artifact": cycle["artifact"],
                "lens": cycle["lens"],
                "calls": cycle["calls"],
                "max_calls": cycle["max_calls"],
                "remaining": cycle["max_calls"] - cycle["calls"],
                "freshness": freshness,
                "original_projection": cycle["projection"],
                "review_sha256": file_revision(path),
            }
        )
    return report


def adopt_bundle(project: str, data: dict, request: dict, graph: dict, *, preview: bool = False) -> dict:
    from .practical import digest

    validate_state(data)
    run = data["assessment_run"]
    original = deepcopy(run)
    old_contract = bundle_contract(run, graph)
    if graph["_graph_version"] not in ("3.2", "3.3"):
        raise ValueError("Register or visual bundle adoption requires graph 3.2 or 3.3")
    if any(request[key] != run[key] for key in ("scenario", "source", "scope", "reporting")) or request.get(
        "workload_context"
    ) != run.get("workload_context"):
        raise ValueError("Bundle adoption cannot change the existing authorized assessment evidence scope")
    want_visual = bool(request.get("visual_charts", False))
    if want_visual and graph["_graph_version"] != "3.3":
        raise ValueError("visual_charts bundle adoption requires graph 3.3")
    selected = request["source"] in ("azure", "combined") or request.get("action_register", False)
    target_contract = BUNDLE_V3 if want_visual else BUNDLE_V2
    if not (selected or want_visual) or (
        old_contract == target_contract
        and bool(run.get("action_register")) == bool(selected)
        and bool(run.get("visual_charts", False)) == want_visual
    ):
        raise ValueError("Explicit bundle upgrade selection required; already selected bundles cannot renew allowance")
    receipt = request.get("receipt")
    if not preview:
        _receipt(receipt)
        if receipt["request_id"] in {
            run["receipt"]["request_id"],
            run.get("acceptance", {}).get("request_id"),
            run.get("bundle_adoption_receipt", {}).get("request_id"),
        }:
            raise ValueError("Bundle adoption requires its own actual owner scope response")
    links, cycles = adoption_links(project, data, request, graph)
    old_outputs = required_outputs(run, graph)
    run["bundle_contract"] = target_contract
    run["action_register"] = bool(selected)
    if target_contract == BUNDLE_V3:
        run["visual_charts"] = True
    if receipt is not None and receipt.get("approved") is True:
        run["bundle_adoption_receipt"] = deepcopy(receipt)
    run["scope_digest"] = digest(scope_projection(run))
    run["review_links"].update(links)
    phases = route(run, graph)
    if phases.index(run["phase"]) >= phases.index("analysis"):
        run["phase"] = "analysis"
        run["completed_phases"] = phases[: phases.index("analysis")]
    run["status"] = "in_progress"
    for key in ("acceptance", "accepted_at", "reviews"):
        run.pop(key, None)
    outputs = required_outputs(run, graph)
    changes = [relative for relative in outputs if relative not in old_outputs]
    revisions = {relative: file_revision(safe_path(project_dir(project), relative)) for relative in outputs}
    if not preview:
        data.setdefault("decision_log", []).append(
            {
                "decision": "Explicit owner-scoped register adoption; preserve prior acceptance and review allowance",
                "receipt": deepcopy(receipt),
                "prior_assessment_run": original,
                "required_output_changes": changes,
                "timestamp": _iso_now(),
            }
        )
    return {
        "status": "adopted",
        "phase": run["phase"],
        "old_bundle_contract": old_contract,
        "bundle_contract": run["bundle_contract"],
        "action_register": run["action_register"],
        **({"visual_charts": True} if run.get("visual_charts") else {}),
        "required_outputs": outputs,
        "required_output_changes": changes,
        "output_revisions": revisions,
        "prior_frozen_inputs": original["frozen_inputs"],
        "prior_status": original["status"],
        "cycles": cycles,
        "review_extension_required": any(cycle["remaining"] <= 0 for cycle in cycles),
        "historical_cycles": historical_cycles(project, data),
    }


def mutate(
    project: str, data: dict, action: str, request: dict, phase: str | None = None, *, preview: bool = False
) -> dict:
    from .practical import digest

    graph_path = resolve_plugin_asset(".github/skills/apex-workflow-engine/templates/workflow-graph.json")
    if hasattr(data, "input_revisions"):
        _watch(data, graph_path)
        helper = resolve_plugin_asset("tools/scripts/assessment-cost.mjs")
        _watch(data, helper)
    graph = profile()
    if action in ("start", "adopt"):
        if phase is not None:
            raise ValueError("Start/adopt cannot select an arbitrary phase; the graph entry determines routing")
        validate_scope(request, require_approval=not preview)
        if enabled(data) or data.get("assessment_run") is not None:
            if action != "adopt":
                raise ValueError("Assessment already selected; resume it rather than resetting history")
            return adopt_bundle(project, data, request, graph, preview=preview)
        if action == "start" and (
            data.get("review_attempts")
            or data.get("decisions", {}).get("review_cycles")
            or any(item.get("status") != "pending" for item in data.get("steps", {}).values())
        ):
            raise ValueError("Existing project history requires explicit adoption")
        links, cycles = adoption_links(project, data, request, graph)
        history = historical_cycles(project, data)
        version = graph["_graph_version"]
        want_visual = bool(request.get("visual_charts", False))
        if want_visual and version != "3.3":
            raise ValueError("visual_charts selection requires graph 3.3")
        if version == "3.1" and request.get("action_register"):
            raise ValueError("Register selection requires graph 3.2 or 3.3")
        selected_contract = BUNDLE_V1 if version == "3.1" else (BUNDLE_V3 if want_visual else BUNDLE_V2)
        run = {
            "schema_version": "assessment-run-v1",
            "bundle_contract": selected_contract,
            "action_register": (request["source"] in ("azure", "combined") or request.get("action_register", False))
            if version in ("3.2", "3.3")
            else False,
            **({"visual_charts": True} if selected_contract == BUNDLE_V3 else {}),
            **({"diagram_tool": request["diagram_tool"]} if "diagram_tool" in request else {}),
            **{key: request[key] for key in ("scenario", "source", "scope", "reporting")},
            **({"workload_context": deepcopy(request["workload_context"])} if "workload_context" in request else {}),
            "receipt": request.get("receipt"),
            "phase": graph["entry"],
            "status": "in_progress",
            "completed_phases": [],
            "review_links": links,
            "frozen_inputs": {},
            "coverage": "not_assessed",
            "started_at": _iso_now(),
        }
        run["scope_digest"] = digest(scope_projection(run))
        outputs = required_outputs(run, graph)
        for relative in outputs:
            safe_path(project_dir(project), relative)
        phases = route(run, graph)
        run["completed_phases"].append(graph["entry"])
        run["phase"] = phases[1]
        data.setdefault("decisions", {})["workflow_mode"] = MODE
        data["assessment_run"] = run
        data.setdefault("decision_log", []).append(
            {
                "decision": f"Explicit standalone assessment {action}; preserve delivery and review history",
                "receipt": request.get("receipt"),
                "review_links": links,
                "timestamp": _iso_now(),
            }
        )
        return {
            "status": "started" if action == "start" else "adopted",
            "phase": run["phase"],
            "cycles": cycles,
            "historical_cycles": history,
            "bundle_contract": run["bundle_contract"],
            "action_register": run["action_register"],
            "diagram_tool": run.get("diagram_tool", "python"),
            "required_outputs": outputs,
        }
    if not enabled(data):
        raise ValueError("Explicit assessment start/adoption required")
    validate_state(data)
    run = data["assessment_run"]
    phases = route(run, graph)
    if run["status"] == "accepted":
        raise ValueError("Assessment is terminal")
    if phase is not None and phase != run["phase"]:
        raise ValueError("Assessment phase is out of order")
    if action == "revise":
        if set(request) - {"receipt", "expected_revision"}:
            raise ValueError("Revise cannot change authorized scope, material inputs or review accounting")
        _receipt(request.get("receipt"))
        if request["receipt"]["request_id"] == run["receipt"]["request_id"]:
            raise ValueError("Revise requires its own actual owner response, not upfront scope approval")
        returns = [
            edge
            for edge in graph.get("return_edges", [])
            if edge["from"] == run["phase"] and edge["to"] == "review" and edge["condition"] == "on_refine"
        ]
        if len(returns) != 1:
            raise ValueError("No authorized assessment repair return from the current graph phase")
        data.setdefault("decision_log", []).append(
            {
                "decision": "Owner-approved assessment repair return; preserve scope and spent review allowance",
                "receipt": request["receipt"],
                "from": run["phase"],
                "to": "review",
                "completed_phases": list(run["completed_phases"]),
                "timestamp": _iso_now(),
            }
        )
        run["phase"] = "review"
        run["completed_phases"] = phases[: phases.index("review")]
        return {"status": run["status"], "phase": run["phase"], "revised": True}
    if action == "accept":
        if run["phase"] != "acceptance":
            raise ValueError("Assessment cannot be accepted before its final graph gate")
        if set(request) - {"receipt", "expected_revision"}:
            raise ValueError("Unknown assessment acceptance fields")
        _receipt(request.get("receipt"))
        if request["receipt"]["request_id"] in {
            run["receipt"]["request_id"],
            run.get("bundle_adoption_receipt", {}).get("request_id"),
        }:
            raise ValueError("Final acceptance requires its own actual owner response, not upfront scope approval")
        ready = readiness(project, data)
        if ready["status"] != "ready":
            raise ValueError(f"Assessment acceptance blocked: {ready['error']}")
        run["acceptance"] = {**request["receipt"]}
        run["accepted_at"] = _iso_now()
        run["reviews"] = ready["reviews"]
        data.setdefault("decision_log", []).append(
            {
                "decision": "Accept standalone assessment bundle; no implementation authorization",
                "receipt": request["receipt"],
                "inputs": run["frozen_inputs"],
                "reviews": ready["reviews"],
                "timestamp": _iso_now(),
            }
        )
    elif action == "advance":
        if set(request) - {"expected_revision", "refresh_inputs"}:
            raise ValueError("Advance cannot alter authorized assessment scope")
        if phase is None or graph["nodes"][run["phase"]]["type"] == "gate":
            raise ValueError("Explicit current phase required; final acceptance needs actual owner receipt")
        for previous in phases[: phases.index(phase) + 1]:
            check_outputs(project, data, previous, graph)
        if request.get("refresh_inputs") is not None and (phase != "review" or request["refresh_inputs"] is not True):
            raise ValueError("refresh_inputs:true is supported only at the current review phase")
        if phase == "diagram" or request.get("refresh_inputs"):
            frozen = {}
            for previous in phases[: phases.index("review")]:
                frozen.update(check_outputs(project, data, previous, graph))
            run["frozen_inputs"] = frozen
            if request.get("refresh_inputs"):
                return {"status": "in_progress", "phase": run["phase"], "inputs_refreshed": True}
        if phase == "review":
            check_reviews(project, data, graph)
    else:
        raise ValueError("Unknown assessment action")
    run["completed_phases"].append(run["phase"])
    run["phase"] = phases[phases.index(run["phase"]) + 1]
    run["status"] = "accepted" if run["phase"] == graph["terminal"] else "in_progress"
    return {"status": run["status"], "phase": run["phase"]}


def handoff(project: str, data: dict, auto_selected: bool = False) -> dict:
    validate_state(data)
    run = data["assessment_run"]
    graph = profile()
    terminal = run["phase"] == graph["terminal"]
    return {
        "status": "TERMINAL" if terminal else "READY",
        "project": project,
        "auto_selected": auto_selected,
        "workflow_mode": MODE,
        "workflow_contract": data.get("decisions", {}).get("workflow_contract") or "legacy",
        "active_step": None,
        "phase": run["phase"],
        "checkpoint": run["phase"],
        "step_status": run["status"],
        "next_owner": None if terminal else graph["nodes"][run["phase"]]["agent"],
        "frozen_artifacts": sorted(run["frozen_inputs"]),
        "bundle_contract": bundle_contract(run, graph),
        "action_register": run.get("action_register", False),
        "required_outputs": required_outputs(run, graph),
        "coverage": run["coverage"],
        "assessment_run": run,
        "readiness": readiness(project, data) if run["phase"] in ("review", "acceptance", "terminal") else None,
        "resume_command": f"apex-recall handoff {project} --json",
        "delegation_prompt": None
        if terminal
        else f"Resume authorized standalone assessment {project} at {run['phase']}; no numeric delivery transitions.",
    }
