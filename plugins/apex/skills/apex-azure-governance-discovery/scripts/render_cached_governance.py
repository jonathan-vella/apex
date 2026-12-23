#!/usr/bin/env python3
# ruff: noqa: E501
"""Cached governance renderer — offline artifact generation.

Reads an existing governance-constraints-v1 JSON envelope (e.g. from the
scheduled baseline workflow) and writes project-local governance artifacts
without calling Azure. This is the mandatory cached-mode render path.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import UTC, datetime
from pathlib import Path

from discover import _cache_is_fresh, private_rule_output, rule_evidence_errors, write_private_rule_envelope
from governance_baseline import load_governance_json

# Import shared renderer (no Azure dependencies)
from render_governance import (
    DEFAULT_TTL_DAYS,
    _build_discovery_metadata,
    _completeness_signature,
    _extract_management_groups,
    emit_preview_md,
    extract_arch_resources,
    write_project_artifact,
)


def _discovery_timestamp(value: object) -> str:
    try:
        timestamp = datetime.fromisoformat(value.replace("Z", "+00:00")) if isinstance(value, str) else None
    except ValueError as error:
        raise ValueError("Invalid original discovery timestamp; refresh required") from error
    if timestamp is None or timestamp.tzinfo is None or timestamp > datetime.now(UTC):
        raise ValueError("Missing or untrustworthy original discovery timestamp; refresh required")
    return str(value)


def _synthesise_discovery_metadata(envelope: dict, in_path: Path) -> dict:
    """Build a `discovery_metadata` envelope for a cached baseline.

    Older baselines (collected before the workflow contract was extended)
    omit `discovery_metadata`. The cached path MUST still emit a complete
    L0 envelope so downstream consumers (Planner, CodeGen, Deploy) can
    short-circuit on signature match per Phase 4. The synthesised envelope
    flows through the SAME `_build_discovery_metadata` + `_completeness_signature`
    helpers as discover.py — see test_signature_parity.py.
    """
    findings = envelope.get("findings", []) or []
    # Baselines do not carry the raw `kept_assignments` list, but the
    # per-finding `scope` field captures the MG ancestry the live path
    # would have extracted. Re-pack findings as pseudo-assignments so the
    # shared helper resolves the same MG ids.
    pseudo_assignments = [{"properties": {"scope": f.get("scope", "")}} for f in findings if f.get("scope")]
    management_groups = _extract_management_groups(pseudo_assignments)

    discovered_at = _discovery_timestamp(envelope.get("discovered_at"))
    page_counts = {
        "policyAssignments": len(envelope.get("findings", []) or []),
        "policyDefinitions": len(envelope.get("assignment_inventory", []) or []),
        "policyExemptions": len(envelope.get("exemptions", []) or []),
    }
    return _build_discovery_metadata(
        findings=findings,
        subscription_id=envelope.get("subscription_id", "unknown"),
        management_groups=management_groups,
        page_counts=page_counts,
        discovered_at=discovered_at,
        discovery_status=envelope.get("discovery_status", "COMPLETE"),
        ttl_days=envelope.get("ttl_days", DEFAULT_TTL_DAYS),
        source="github-actions-baseline",
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="render_cached_governance",
        description="Render governance artifacts from a cached baseline envelope.",
        allow_abbrev=False,
    )
    parser.add_argument("--in", dest="input", required=True, help="Path to governance-constraints-v1 JSON envelope.")
    parser.add_argument("--out", required=True, help="Path to project-local 04-governance-constraints.json.")
    parser.add_argument(
        "--retain-rule-evidence", action="store_true",
        help="Require existing full-rule evidence and owner-only output outside Git; never reconstruct missing rules.",
    )
    parser.add_argument(
        "--subscription",
        default=None,
        help="Target subscription ID; required for the alz-corp-default baseline, ignored otherwise.",
    )
    parser.add_argument(
        "--arch", default=None, help="Path to 02-architecture-assessment.md for policy→resource mapping."
    )
    parser.add_argument(
        "--project",
        default=None,
        help="Target project name; binds missing project or verifies match on project-bound snapshots.",
    )
    args = parser.parse_args(argv)

    in_path = Path(args.input)
    out_path = Path(args.out)

    if not in_path.exists():
        status = {"status": "FAILED", "error": "input-missing", "detail": f"{in_path} not found"}
        sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
        return 2

    try:
        envelope = load_governance_json(in_path)
    except (json.JSONDecodeError, OSError, ValueError) as e:
        status = {"status": "FAILED", "error": "input-parse", "detail": str(e)}
        sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
        return 2

    if not isinstance(envelope, dict) or envelope.get("schema_version") != "governance-constraints-v1":
        status = {"status": "FAILED", "error": "schema-mismatch", "detail": "Not a governance-constraints-v1 envelope"}
        sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
        return 2

    if args.retain_rule_evidence or "rule_evidence" in envelope:
        errors = rule_evidence_errors(envelope)
        try:
            private_rule_output(in_path)
            private_rule_output(out_path)
        except (OSError, ValueError) as error:
            errors.append(str(error))
        if errors:
            sys.stdout.write(json.dumps({"status": "FAILED", "error": "policy-rule-evidence", "detail": errors[0]}) + "\n")
            return 2

    if envelope.get("source") == "alz-corp-default":
        target = args.subscription or ""
        if not re.fullmatch(r"[0-9a-fA-F-]{36}", target):
            status = {
                "status": "FAILED",
                "error": "subscription-required",
                "detail": "The ALZ Corp default is rendered for a target; pass --subscription <subscription-id>",
            }
            sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
            return 2
        # The baseline's synthetic id must not leak into the project artifact; keep it only as provenance.
        provenance = envelope.setdefault("provenance", {})
        provenance["baseline_subscription_id"] = envelope.get("subscription_id")
        envelope["subscription_id"] = target
        scope = (envelope.get("discovery_metadata") or {}).get("scope")
        if isinstance(scope, dict):
            scope["subscription_id"] = target
        # Static policy set, evaluated now; the generation date says nothing about tenant freshness.
        rendered_at = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        envelope["discovered_at"] = rendered_at
        if isinstance(envelope.get("discovery_metadata"), dict):
            envelope["discovery_metadata"]["discovered_at"] = rendered_at

    try:
        metadata = envelope.get("discovery_metadata")
        timestamp = metadata.get("discovered_at") if isinstance(metadata, dict) else envelope.get("discovered_at")
        envelope["discovered_at"] = _discovery_timestamp(timestamp)
    except ValueError as error:
        status = {"status": "FAILED", "error": "discovery-provenance", "detail": str(error)}
        sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
        return 2

    # Normalize null property paths to "" (schema requires string, not null)
    for finding in envelope.get("findings", []):
        if finding.get("azurePropertyPath") is None:
            finding["azurePropertyPath"] = ""
        if finding.get("bicepPropertyPath") is None:
            finding["bicepPropertyPath"] = ""
    # policies is an alias of findings — update if it's a separate list reference
    for finding in envelope.get("policies", []):
        if finding.get("azurePropertyPath") is None:
            finding["azurePropertyPath"] = ""
        if finding.get("bicepPropertyPath") is None:
            finding["bicepPropertyPath"] = ""

    # Bind or validate project name explicitly (baseline collector uses placeholder "governance-baseline")
    existing_project = envelope.get("project")
    inferred_project = args.project
    if not inferred_project:
        parts = out_path.parts
        for i, p in enumerate(parts):
            if p == "agent-output" and i + 1 < len(parts):
                inferred_project = parts[i + 1]
                break
    if inferred_project:
        if existing_project and existing_project != "governance-baseline" and existing_project != inferred_project:
            status = {
                "status": "FAILED",
                "error": "project-mismatch",
                "detail": f"Snapshot belongs to project '{existing_project}', not '{inferred_project}'",
            }
            sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
            return 2
        envelope["project"] = inferred_project

    # Phase 3b: synthesise `discovery_metadata` when the baseline envelope
    # predates the per-subscription contract. The workflow update populates
    # it on new runs; this branch is the gap-filler for historical baselines.
    if envelope.get("discovery_metadata") is None:
        envelope["discovery_metadata"] = _synthesise_discovery_metadata(envelope, in_path)
        # Tag the envelope so consumers can distinguish cached vs live
        # attestation when reading the file directly. The synthesis branch
        # always overrides any prior empty/blank source value because a
        # cached path is, by definition, baseline-sourced.
        envelope["source"] = "github-actions-baseline"
    else:
        # The PowerShell baseline collector emits the metadata fields but
        # delegates signature computation to Python (the canonical helper)
        # so the cached path is byte-identical to the live path for the
        # same upstream findings. If the externally-supplied signature is
        # empty, fill it in here. Pre-populated signatures (e.g. from
        # tests or future PS upgrades) are preserved untouched.
        meta = envelope["discovery_metadata"]
        if not meta.get("completeness_signature"):
            meta["completeness_signature"] = _completeness_signature(envelope.get("findings", []) or [])

    if envelope.get("discovery_status") != "COMPLETE" or not _cache_is_fresh(envelope):
        status = {
            "status": "FAILED", "error": "refresh-required",
            "detail": "Cached governance is incomplete, outside TTL, or has an invalid exemption; refresh required",
        }
        sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
        return 2

    if "rule_evidence" in envelope:
        try:
            write_private_rule_envelope(out_path, envelope)
        except (OSError, ValueError):
            sys.stdout.write(json.dumps({"status": "FAILED", "error": "private-evidence-write"}) + "\n")
            return 2
    else:
        project_dir = out_path.parent.parent if out_path.parent.name == "contracts" else out_path.parent
        write_project_artifact(project_dir, out_path, json.dumps(envelope, indent=2, sort_keys=False) + "\n")

    arch_resources = extract_arch_resources(args.arch) if args.arch else None
    preview_path = emit_preview_md(envelope, out_path, arch_resources=arch_resources)

    summary = envelope.get("discovery_summary") or {}
    status = {
        "status": envelope.get("discovery_status", "COMPLETE"),
        "cache_hit": True,
        "cached_baseline": True,
        "assignment_total": summary.get("assignment_total", 0),
        "blockers": summary.get("blocker_count", 0),
        "caller_identity": summary.get("caller_identity_count", 0),
        "auto_remediate": summary.get("auto_remediate_count", 0),
        "exempted": summary.get("exempted_count", 0),
        "out_path": str(out_path),
    }
    sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")

    if preview_path:
        if "rule_evidence" in envelope:
            preview_path.chmod(0o600)
        print(f"preview: wrote {preview_path}", file=sys.stderr)

    return 0


if __name__ == "__main__":
    sys.exit(main())
