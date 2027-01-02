#!/usr/bin/env python3
"""Collect a Management Group governance-baseline-v1 archive (.json.gz).

Enumerates descendant subscriptions under an Azure Management Group using the
ARM Management Groups descendants API (following @odata.nextLink pagination),
checks subscription state and quota metadata, runs `discover.py` per active
subscription, validates the assembled envelope against the
`governance-baseline-v1` contract, and writes a gzipped JSON baseline.

Requires only the 7 least-privilege read-only ARM actions:
- Microsoft.Management/managementGroups/read
- Microsoft.Management/managementGroups/descendants/read
- Microsoft.Resources/subscriptions/read
- Microsoft.Authorization/policyAssignments/read
- Microsoft.Authorization/policyDefinitions/read
- Microsoft.Authorization/policySetDefinitions/read
- Microsoft.Authorization/policyExemptions/read

Stdout always emits exactly one compact, non-identifying JSON status line.
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

from governance_baseline import load_governance_json

# Windows: never resolve executables (az) from the current directory.
os.environ["NoDefaultCurrentDirectoryInExePath"] = "1"

ARM = "https://management.azure.com"
MG_API_VERSION = "2021-04-01"
SUB_API_VERSION = "2022-12-01"
EXCLUDED_REASONS = frozenset({"disabled", "AAD_quota", "unreadable", "processing_error"})


def _az_rest(method: str, url: str) -> tuple[int, dict[str, Any] | None, str]:
    """Invoke `az rest` and return (returncode, parsed_json_or_none, stderr)."""
    proc = subprocess.run(
        ["az", "rest", "--method", method, "--url", url, "-o", "json"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return proc.returncode, None, (proc.stderr or proc.stdout or "").strip()
    try:
        parsed = json.loads(proc.stdout) if proc.stdout.strip() else {}
    except json.JSONDecodeError as exc:
        return 2, None, f"Invalid JSON from az rest: {exc}"
    return 0, parsed if isinstance(parsed, dict) else {"value": parsed}, ""


def enumerate_mg_subscriptions(
    management_group_id: str,
    rest_fn=_az_rest,
) -> tuple[list[str], bool, list[str]]:
    """Enumerate all descendant subscription IDs under a Management Group.

    Follows `nextLink` pagination until exhausted. Returns:
    (sorted_unique_subscription_ids, pagination_complete, error_messages)
    """
    encoded_mg = quote(management_group_id, safe="")
    next_url: str | None = (
        f"{ARM}/providers/Microsoft.Management/managementGroups/"
        f"{encoded_mg}/descendants?api-version={MG_API_VERSION}"
    )
    seen_urls: set[str] = set()
    sub_ids: list[str] = []
    seen_subs: set[str] = set()
    errors: list[str] = []
    pagination_complete = True

    while next_url:
        if next_url in seen_urls:
            pagination_complete = False
            errors.append("Pagination loop detected in Management Group descendants response")
            break
        seen_urls.add(next_url)

        rc, payload, stderr = rest_fn("GET", next_url)
        if rc != 0 or payload is None:
            pagination_complete = False
            errors.append(f"Failed to list Management Group descendants: {stderr or f'exit {rc}'}")
            break

        items = payload.get("value")
        if not isinstance(items, list):
            pagination_complete = False
            errors.append("Malformed Management Group descendants response: missing 'value' list")
            break

        for item in items:
            if not isinstance(item, dict):
                continue
            item_type = str(item.get("type") or "").lower()
            if item_type in ("/subscriptions", "microsoft.management/managementgroups/subscriptions"):
                sub_id = str(item.get("name") or "").strip()
                if not sub_id:
                    raw_id = str(item.get("id") or "")
                    if "/subscriptions/" in raw_id.lower():
                        sub_id = raw_id.rsplit("/", 1)[-1].strip()
                if sub_id and sub_id not in seen_subs:
                    seen_subs.add(sub_id)
                    sub_ids.append(sub_id)

        raw_next = payload.get("nextLink") or payload.get("@odata.nextLink")
        next_url = str(raw_next).strip() if isinstance(raw_next, str) and raw_next.strip() else None

    sub_ids.sort()
    return sub_ids, pagination_complete, errors


def classify_subscription(
    subscription_id: str,
    rest_fn=_az_rest,
) -> tuple[bool, dict[str, Any] | None]:
    """Inspect subscription metadata to decide whether to discover or exclude it.

    Returns (eligible, exclusion_record_or_none).
    """
    encoded_sub = quote(subscription_id, safe="")
    url = f"{ARM}/subscriptions/{encoded_sub}?api-version={SUB_API_VERSION}"
    rc, payload, stderr = rest_fn("GET", url)
    if rc != 0 or payload is None:
        return False, {
            "subscription_id": subscription_id,
            "reason": "unreadable",
            "detail": (stderr or f"HTTP/CLI exit {rc}")[:240],
        }

    state = str(payload.get("state") or "")
    policies = payload.get("subscriptionPolicies") or {}
    quota_id = str(policies.get("quotaId") or "") if isinstance(policies, dict) else ""

    if state and state.lower() != "enabled":
        rec: dict[str, Any] = {
            "subscription_id": subscription_id,
            "reason": "disabled",
            "detail": f"Subscription state is {state}",
        }
        if quota_id:
            rec["quota_id"] = quota_id
        return False, rec

    if quota_id.upper().startswith("AAD_"):
        return False, {
            "subscription_id": subscription_id,
            "reason": "AAD_quota",
            "detail": f"Subscription quotaId is {quota_id}",
            "quota_id": quota_id,
        }

    return True, None


def run_discover_for_subscription(
    subscription_id: str,
    out_path: Path,
    discover_script: Path,
) -> tuple[int, dict[str, Any] | None, str]:
    """Run discover.py for a single subscription and return (rc, envelope, stderr)."""
    proc = subprocess.run(
        [
            sys.executable,
            "-E",
            "-s",
            str(discover_script),
            "--project",
            "governance-baseline",
            "--subscription",
            subscription_id,
            "--out",
            str(out_path),
            "--refresh",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode not in (0, 1) or not out_path.exists():
        detail = (proc.stderr or proc.stdout or f"discover.py exited {proc.returncode}").strip()
        return proc.returncode or 2, None, detail[:240]
    try:
        envelope = json.loads(out_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return 2, None, f"Failed to parse discover.py output: {exc}"
    if not isinstance(envelope, dict):
        return 2, None, "discover.py output root is not a JSON object"
    envelope["source"] = "github-actions-baseline"
    if isinstance(envelope.get("discovery_metadata"), dict):
        envelope["discovery_metadata"]["source"] = "github-actions-baseline"
    return proc.returncode, envelope, ""


def validate_baseline_envelope(baseline: dict[str, Any]) -> list[str]:
    """Validate an assembled baseline against the governance-baseline-v1 contract."""
    errors: list[str] = []
    if not isinstance(baseline, dict):
        return ["baseline root must be an object"]

    required_top = [
        "schema_version",
        "management_group_id",
        "coverage_status",
        "subscriptions_discovered",
        "subscriptions_processed",
        "subscriptions_skipped",
        "subscriptions_excluded",
        "summary",
        "subscriptions",
    ]
    for key in required_top:
        if key not in baseline:
            errors.append(f"missing required field '{key}'")

    allowed_top = set(required_top) | {
        "baseline_kind",
        "alz_library_ref",
        "azure_policy_ref",
        "generated_at",
    }
    extra = sorted(set(baseline.keys()) - allowed_top)
    if extra:
        errors.append(f"unexpected top-level fields: {', '.join(extra)}")

    if baseline.get("schema_version") != "governance-baseline-v1":
        errors.append(f"schema_version must be 'governance-baseline-v1', got {baseline.get('schema_version')!r}")
    if not isinstance(baseline.get("management_group_id"), str) or not baseline["management_group_id"]:
        errors.append("management_group_id must be a non-empty string")
    if baseline.get("coverage_status") not in ("COMPLETE", "PARTIAL"):
        errors.append(f"coverage_status must be COMPLETE or PARTIAL, got {baseline.get('coverage_status')!r}")

    discovered = baseline.get("subscriptions_discovered")
    processed = baseline.get("subscriptions_processed")
    skipped = baseline.get("subscriptions_skipped")
    excluded = baseline.get("subscriptions_excluded")
    subscriptions = baseline.get("subscriptions")

    if not isinstance(discovered, int) or isinstance(discovered, bool) or discovered < 0:
        errors.append("subscriptions_discovered must be a non-negative integer")
    if not isinstance(processed, int) or isinstance(processed, bool) or processed < 0:
        errors.append("subscriptions_processed must be a non-negative integer")
    if not isinstance(skipped, list) or not all(isinstance(s, str) for s in skipped):
        errors.append("subscriptions_skipped must be a list of strings")
    if not isinstance(excluded, list):
        errors.append("subscriptions_excluded must be a list")
    else:
        for idx, item in enumerate(excluded):
            if not isinstance(item, dict):
                errors.append(f"subscriptions_excluded[{idx}] must be an object")
                continue
            if not isinstance(item.get("subscription_id"), str) or not item["subscription_id"]:
                errors.append(f"subscriptions_excluded[{idx}].subscription_id must be a non-empty string")
            if item.get("reason") not in EXCLUDED_REASONS:
                errors.append(f"subscriptions_excluded[{idx}].reason invalid: {item.get('reason')!r}")

    if not isinstance(subscriptions, dict):
        errors.append("subscriptions must be an object")
    else:
        if isinstance(processed, int) and processed != len(subscriptions):
            errors.append(f"subscriptions_processed ({processed}) != len(subscriptions) ({len(subscriptions)})")
        for sub_id, env in subscriptions.items():
            if not isinstance(env, dict):
                errors.append(f"subscriptions[{sub_id}] must be an object")
                continue
            if env.get("schema_version") != "governance-constraints-v1":
                errors.append(f"subscriptions[{sub_id}].schema_version must be 'governance-constraints-v1'")
            for req in ("subscription_id", "discovered_at", "findings"):
                if req not in env:
                    errors.append(f"subscriptions[{sub_id}] missing '{req}'")
            if not isinstance(env.get("findings"), list):
                errors.append(f"subscriptions[{sub_id}].findings must be a list")

    if (
        isinstance(discovered, int)
        and isinstance(processed, int)
        and isinstance(skipped, list)
        and isinstance(excluded, list)
        and discovered != processed + len(skipped) + len(excluded)
    ):
        errors.append(
            f"accounting mismatch: discovered ({discovered}) != "
            f"processed ({processed}) + skipped ({len(skipped)}) + excluded ({len(excluded)})"
        )

    summary = baseline.get("summary")
    if not isinstance(summary, dict):
        errors.append("summary must be an object")
    else:
        for key in ("total_findings", "total_blockers", "total_auto_remediate", "subscriptions_complete"):
            val = summary.get(key)
            if not isinstance(val, int) or isinstance(val, bool) or val < 0:
                errors.append(f"summary.{key} must be a non-negative integer")

    return errors


def _canonical_policy_fingerprint(baseline: dict[str, Any]) -> str:
    """Stable fingerprint of policy content ignoring volatile timestamps."""
    subs = baseline.get("subscriptions") or {}
    projected: dict[str, Any] = {}
    for sub_id in sorted(subs.keys()):
        env = subs[sub_id] or {}
        projected[sub_id] = {
            "discovery_status": env.get("discovery_status"),
            "findings": env.get("findings", []),
            "tags_required": env.get("tags_required", []),
            "allowed_locations": env.get("allowed_locations", []),
            "unresolved_scopes": env.get("unresolved_scopes", []),
        }
    canonical = {
        "management_group_id": baseline.get("management_group_id"),
        "coverage_status": baseline.get("coverage_status"),
        "subscriptions_skipped": sorted(baseline.get("subscriptions_skipped") or []),
        "subscriptions_excluded": baseline.get("subscriptions_excluded") or [],
        "subscriptions": projected,
    }
    return json.dumps(canonical, sort_keys=True, separators=(",", ":"))


def collect_mg_baseline(
    management_group_id: str,
    *,
    skip_subscriptions: list[str] | None = None,
    rest_fn=_az_rest,
    discover_fn=run_discover_for_subscription,
    discover_script: Path | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Collect and assemble a governance-baseline-v1 object for a Management Group."""
    script_path = discover_script or (Path(__file__).resolve().parent / "discover.py")
    skip_set = {s.strip() for s in (skip_subscriptions or []) if s and s.strip()}

    sub_ids, pagination_complete, enum_errors = enumerate_mg_subscriptions(management_group_id, rest_fn=rest_fn)
    subscriptions: dict[str, dict[str, Any]] = {}
    skipped: list[str] = []
    excluded: list[dict[str, Any]] = []
    any_partial = not pagination_complete

    with tempfile.TemporaryDirectory(prefix="apex-mg-baseline-") as tmp_dir:
        tmp_root = Path(tmp_dir)
        for idx, sub_id in enumerate(sub_ids):
            if sub_id in skip_set:
                skipped.append(sub_id)
                continue

            eligible, exclusion = classify_subscription(sub_id, rest_fn=rest_fn)
            if not eligible and exclusion is not None:
                excluded.append(exclusion)
                if exclusion.get("reason") in ("unreadable", "processing_error"):
                    any_partial = True
                continue

            sub_out = tmp_root / f"sub-{idx}.json"
            rc, envelope, err = discover_fn(sub_id, sub_out, script_path)
            if envelope is None or rc not in (0, 1):
                excluded.append(
                    {
                        "subscription_id": sub_id,
                        "reason": "processing_error",
                        "detail": err or f"discover.py failed with exit {rc}",
                    }
                )
                any_partial = True
                continue

            if rc == 1 or envelope.get("discovery_status") != "COMPLETE":
                any_partial = True
            subscriptions[sub_id] = envelope

    total_findings = 0
    total_blockers = 0
    total_auto_remediate = 0
    subscriptions_complete = 0
    for env in subscriptions.values():
        findings = env.get("findings") or []
        total_findings += len(findings)
        summary = env.get("discovery_summary") or {}
        if "blocker_count" in summary:
            total_blockers += int(summary.get("blocker_count") or 0)
        else:
            total_blockers += sum(1 for f in findings if f.get("classification") == "blocker")
        if "auto_remediate_count" in summary:
            total_auto_remediate += int(summary.get("auto_remediate_count") or 0)
        else:
            total_auto_remediate += sum(1 for f in findings if f.get("classification") == "auto-remediate")
        if env.get("discovery_status") == "COMPLETE":
            subscriptions_complete += 1

    baseline: dict[str, Any] = {
        "schema_version": "governance-baseline-v1",
        "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "management_group_id": management_group_id,
        "coverage_status": "PARTIAL" if any_partial else "COMPLETE",
        "subscriptions_discovered": len(sub_ids),
        "subscriptions_processed": len(subscriptions),
        "subscriptions_skipped": skipped,
        "subscriptions_excluded": excluded,
        "summary": {
            "total_findings": total_findings,
            "total_blockers": total_blockers,
            "total_auto_remediate": total_auto_remediate,
            "subscriptions_complete": subscriptions_complete,
        },
        "subscriptions": subscriptions,
    }
    return baseline, enum_errors


def _baseline_age_days(baseline: dict[str, Any], *, now: datetime | None = None) -> float | None:
    """Return the age in days of the oldest discovery timestamp in a baseline."""
    ref_now = now or datetime.now(UTC)
    timestamps: list[datetime] = []
    subs = baseline.get("subscriptions") or {}
    for env in subs.values():
        if not isinstance(env, dict):
            continue
        raw_ts = env.get("discovered_at")
        if isinstance(raw_ts, str) and raw_ts:
            try:
                dt = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
                if dt.tzinfo is not None:
                    timestamps.append(dt)
            except ValueError:
                return None
    if not timestamps:
        raw_gen = baseline.get("generated_at")
        if isinstance(raw_gen, str) and raw_gen:
            try:
                dt = datetime.fromisoformat(raw_gen.replace("Z", "+00:00"))
                if dt.tzinfo is not None:
                    timestamps.append(dt)
            except ValueError:
                return None
    if not timestamps:
        return None
    oldest = min(timestamps)
    return max(0.0, (ref_now - oldest).total_seconds() / 86400.0)


def _check_out_path(out_path: Path) -> None:
    # The GitHub Action echoes this path into GITHUB_OUTPUT, where a line break adds extra outputs.
    if "\n" in str(out_path) or "\r" in str(out_path):
        raise ValueError("The output path must not contain line breaks")
    # Resolve the raw path: ".." applies after links are followed, as it does for the write.
    if out_path.is_symlink() or not out_path.resolve().is_relative_to(Path.cwd().resolve()):
        raise ValueError(f"Refusing to write the governance baseline through a link or outside {Path.cwd()}: {out_path}")


def write_baseline_gz(baseline: dict[str, Any], out_path: Path) -> None:
    """Write a deterministic gzipped JSON baseline (mtime=0 for clean diffs)."""
    _check_out_path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(baseline, indent=2, sort_keys=False) + "\n").encode("utf-8")
    with out_path.open("wb") as fh:
        with gzip.GzipFile(filename="", mode="wb", fileobj=fh, mtime=0) as gz:
            gz.write(raw)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="collect_mg_baseline",
        description="Collect a Management Group governance-baseline-v1 archive (.json.gz).",
    )
    parser.add_argument("--management-group-id", required=True, help="Target Azure Management Group ID.")
    parser.add_argument(
        "--out",
        default=".github/data/governance-policy-baseline.json.gz",
        help="Output path for gzipped governance baseline.",
    )
    parser.add_argument(
        "--skip-subscription",
        action="append",
        default=[],
        help="Subscription ID to explicitly skip (repeatable).",
    )
    parser.add_argument(
        "--check-changed",
        action="store_true",
        help="Compare against existing --out baseline and skip rewrite if policy content is unchanged and fresh.",
    )
    parser.add_argument(
        "--refresh-after-days",
        type=float,
        default=5.0,
        help="Force rewrite when existing baseline is older than this many days (default: 5.0, inside 7-day TTL).",
    )
    args = parser.parse_args(argv)

    out_path = Path(args.out)
    try:
        _check_out_path(out_path)
    except ValueError as exc:
        parser.error(str(exc))
    previous_fingerprint: str | None = None
    previous_stale = False
    if args.check_changed and out_path.exists():
        try:
            prev_baseline = load_governance_json(out_path)
            previous_fingerprint = _canonical_policy_fingerprint(prev_baseline)
            age_days = _baseline_age_days(prev_baseline)
            previous_stale = age_days is None or age_days >= args.refresh_after_days
        except (OSError, ValueError, json.JSONDecodeError, gzip.BadGzipFile):
            previous_fingerprint = None
            previous_stale = True

    baseline, enum_errors = collect_mg_baseline(
        args.management_group_id,
        skip_subscriptions=args.skip_subscription,
    )
    validation_errors = validate_baseline_envelope(baseline)
    if validation_errors:
        status = {
            "status": "FAILED",
            "error": "schema-validation",
            "detail": validation_errors[0],
        }
        sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
        return 2

    current_fingerprint = _canonical_policy_fingerprint(baseline)
    changed = previous_fingerprint is None or previous_stale or current_fingerprint != previous_fingerprint
    if changed or not out_path.exists():
        write_baseline_gz(baseline, out_path)

    status = {
        "status": baseline["coverage_status"],
        "coverage_status": baseline["coverage_status"],
        "subscriptions_discovered": baseline["subscriptions_discovered"],
        "subscriptions_processed": baseline["subscriptions_processed"],
        "subscriptions_skipped": len(baseline["subscriptions_skipped"]),
        "subscriptions_excluded": len(baseline["subscriptions_excluded"]),
        "total_findings": baseline["summary"]["total_findings"],
        "total_blockers": baseline["summary"]["total_blockers"],
        "total_auto_remediate": baseline["summary"]["total_auto_remediate"],
        "changed": changed,
        "out_path": str(out_path),
    }
    if enum_errors:
        status["error_count"] = len(enum_errors)
    sys.stdout.write(json.dumps(status, separators=(",", ":")) + "\n")
    return 0 if baseline["coverage_status"] == "COMPLETE" else 1


if __name__ == "__main__":
    raise SystemExit(main())
