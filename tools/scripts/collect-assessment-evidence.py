#!/usr/bin/env python3
"""Read-only, scalar-allowlisted multi-subscription evidence collector for standalone assessments."""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

# Windows: never resolve executables (az) from the current directory.
os.environ["NoDefaultCurrentDirectoryInExePath"] = "1"

SCOPE_RE = re.compile(
    r"^/subscriptions/(?P<sub>[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})"
    r"(?:/resourceGroups/(?P<rg>[A-Za-z0-9_.()-]{1,90}))?$"
)
GUID_RE = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
SECRET_RE = re.compile(
    r"(?i)(?:bearer\s+[A-Za-z0-9._~+/-]+=*|sig=[A-Za-z0-9%/+=]+|password\s*=\s*\S+|accountkey\s*=\s*\S+)"
)
Runner = Callable[[list[str]], tuple[int, str, str]]


def iso_now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def sha256_bytes(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def redact_error_text(message: str) -> str:
    redacted = SECRET_RE.sub("<redacted-secret>", message or "")
    redacted = GUID_RE.sub("<redacted-id>", redacted)
    compact = " ".join(redacted.strip().split())
    return compact[:280] if compact else "CLI probe failed without stderr output"


def default_runner(cmd: list[str]) -> tuple[int, str, str]:
    resolved_cmd = [shutil.which(cmd[0]) or cmd[0], *cmd[1:]] if cmd else cmd
    completed = subprocess.run(resolved_cmd, capture_output=True, text=True, check=False, timeout=120)
    return completed.returncode, completed.stdout, completed.stderr


def safe_project_file(project_root: Path, relative: str) -> Path:
    if not relative or Path(relative).is_absolute() or ".." in relative.split("/") or "\\" in relative:
        raise ValueError(f"Unsafe project-relative path: {relative}")
    resolved_root = project_root.resolve(strict=True)
    target = resolved_root
    for part in relative.split("/"):
        target = target / part
        if target.is_symlink():
            raise ValueError(f"Symlink forbidden: {relative}")
    return target


def safe_workspace_path(workspace_root: Path, relative: str) -> Path:
    if not isinstance(relative, str) or not relative.strip() or Path(relative).is_absolute() or "\\" in relative:
        raise ValueError(f"Unsafe workspace-relative path: {relative}")
    resolved_root = workspace_root.resolve(strict=True)
    if relative.strip() == ".":
        return resolved_root
    parts = [part for part in relative.split("/") if part]
    if not parts or any(part in {".", ".."} for part in parts):
        raise ValueError(f"Unsafe workspace-relative path: {relative}")
    target = resolved_root
    for part in parts:
        target = target / part
        if target.is_symlink():
            raise ValueError(f"Symlink forbidden in iac_paths: {relative}")
    if target.exists() and not target.resolve().is_relative_to(resolved_root):
        raise ValueError(f"Path escapes workspace root: {relative}")
    return target


def write_json_atomic(target: Path, payload: Any) -> bytes:
    target.parent.mkdir(parents=True, exist_ok=True)
    encoded = (json.dumps(payload, indent=2, sort_keys=False) + "\n").encode("utf-8")
    tmp = target.with_name(f".{target.name}.{uuid4().hex}.tmp")
    try:
        with tmp.open("xb") as handle:
            handle.write(encoded)
        tmp.replace(target)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    return encoded


def parse_azure_scope(raw: str) -> tuple[str, str | None]:
    match = SCOPE_RE.fullmatch(raw)
    if not match:
        raise ValueError(f"Invalid Azure scope: {raw}")
    return match.group("sub").lower(), match.group("rg")


def rg_bucket(sub_id: str, rg_name: str, attribution: dict[str, list[str]] | None) -> str:
    if not attribution:
        return "workload"
    qualified = f"/subscriptions/{sub_id}/resourcegroups/{rg_name}".lower()
    bare = rg_name.lower()
    for bucket, label in (
        ("excluded_rgs", "excluded"),
        ("shared_rgs", "shared_platform"),
        ("workload_rgs", "workload"),
    ):
        candidates = {item.lower() for item in attribution.get(bucket, [])}
        if qualified in candidates or bare in candidates:
            return label
    if attribution.get("workload_rgs"):
        return "unattributed"
    return "workload"


def kql_scope_filter(sub_id: str, rg_name: str | None, excluded_rgs: list[str]) -> str:
    clauses = [f"subscriptionId =~ '{sub_id}'"]
    if rg_name:
        safe_rg = rg_name.replace("'", "''")
        clauses.append(f"resourceGroup =~ '{safe_rg}'")
    elif excluded_rgs:
        excluded_names: list[str] = []
        prefix = f"/subscriptions/{sub_id}/resourcegroups/"
        for entry in excluded_rgs:
            low = entry.lower()
            if low.startswith(prefix):
                excluded_names.append(low.removeprefix(prefix).replace("'", "''"))
            elif not low.startswith("/subscriptions/"):
                excluded_names.append(low.replace("'", "''"))
        if excluded_names:
            quoted = ", ".join(f"'{name}'" for name in sorted(set(excluded_names)))
            clauses.append(f"tolower(resourceGroup) !in ({quoted})")
    return " and ".join(clauses)


def run_arg_paginated(
    runner: Runner,
    sub_id: str,
    query: str,
    *,
    max_pages: int = 50,
) -> tuple[list[dict[str, Any]], int, str | None]:
    seen_tokens: set[str] = set()
    rows: list[dict[str, Any]] = []
    skip_token: str | None = None
    pages = 0
    while pages < max_pages:
        cmd = [
            "az",
            "graph",
            "query",
            "--subscriptions",
            sub_id,
            "--first",
            "1000",
            "-q",
            query,
            "-o",
            "json",
        ]
        if skip_token:
            cmd.extend(["--skip-token", skip_token])
        code, stdout, stderr = runner(cmd)
        if code != 0:
            return rows, pages, redact_error_text(stderr)
        try:
            payload = json.loads(stdout)
        except json.JSONDecodeError:
            return rows, pages, "Malformed JSON from az graph query"
        data = payload.get("data") if isinstance(payload, dict) else payload
        if not isinstance(data, list):
            return rows, pages, "Unexpected ARG response shape"
        rows.extend(item for item in data if isinstance(item, dict))
        pages += 1
        next_token = payload.get("skip_token") or payload.get("skipToken") if isinstance(payload, dict) else None
        if not next_token:
            return rows, pages, None
        if not isinstance(next_token, str) or next_token in seen_tokens:
            return rows, pages, "Repeated or invalid ARG continuation token"
        seen_tokens.add(next_token)
        skip_token = next_token
    return rows, pages, "ARG pagination exceeded maximum bounded page count"


def arg_count(runner: Runner, sub_id: str, where_clause: str) -> tuple[int | None, str | None]:
    query = f"Resources | where {where_clause} | summarize total=count()"
    rows, _, err = run_arg_paginated(runner, sub_id, query, max_pages=1)
    if err or not rows:
        return None, err or "Empty count response"
    total = rows[0].get("total")
    return (int(total), None) if isinstance(total, int) else (None, "Invalid ARG count field")


def classify_cli_error(stderr: str) -> str:
    low = (stderr or "").lower()
    if "403" in low or "authorizationfailed" in low or "forbidden" in low or "access denied" in low:
        return "authorization_denied"
    if "429" in low or "throttl" in low or "too many requests" in low:
        return "throttled"
    if "metric" in low and ("not found" in low or "unsupported" in low or "failed to find metric" in low):
        return "unsupported_metric"
    if "timeout" in low or "timed out" in low:
        return "timed_out"
    return "cli_or_service_error"


METRIC_SPECS: dict[str, tuple[str, int, tuple[str, ...]]] = {
    "microsoft.compute/virtualmachines": ("Percentage CPU", 1, ("Average", "Maximum")),
    "microsoft.web/serverfarms": ("CpuPercentage,MemoryPercentage", 2, ("Average", "Maximum")),
    "microsoft.sql/managedinstances": ("avg_cpu_percent,storage_space_used_mb", 2, ("Average", "Maximum")),
    "microsoft.sql/servers/databases": ("cpu_percent,dtu_consumption_percent", 2, ("Average", "Maximum")),
    "microsoft.servicebus/namespaces": ("IncomingMessages,ServerErrors", 2, ("Total",)),
    "microsoft.documentdb/databaseaccounts": ("TotalRequestUnits,NormalizedRUConsumption", 2, ("Average", "Maximum")),
    "microsoft.dbforpostgresql/flexibleservers": ("cpu_percent,memory_percent", 2, ("Average", "Maximum")),
    "microsoft.cache/redis": ("percentProcessorTime,usedmemorypercentage", 2, ("Average", "Maximum")),
    "microsoft.containerservice/managedclusters": (
        "node_cpu_usage_percentage,node_memory_working_set_percentage",
        2,
        ("Average", "Maximum"),
    ),
}

DIAG_TARGET_TYPES = frozenset(
    {
        "microsoft.web/sites",
        "microsoft.sql/managedinstances",
        "microsoft.sql/servers",
        "microsoft.keyvault/vaults",
        "microsoft.servicebus/namespaces",
        "microsoft.storage/storageaccounts",
        "microsoft.containerregistry/registries",
        "microsoft.documentdb/databaseaccounts",
        "microsoft.dbforpostgresql/flexibleservers",
        "microsoft.cache/redis",
        "microsoft.containerservice/managedclusters",
        "microsoft.app/containerapps",
        "microsoft.network/applicationgateways",
        "microsoft.network/azurefirewalls",
    }
)
WILDCARD_SOURCES = frozenset({"*", "internet", "0.0.0.0/0", "::/0"})
IGNORED_STATIC_DIRS = frozenset({".git", "node_modules", ".terraform", ".venv", "venv", "__pycache__", "dist", "build"})
MAX_STATIC_FILE_BYTES = 1_048_576


def _keep_newlines(match: re.Match[str]) -> str:
    return "\n" * match.group(0).count("\n")


def strip_static_comments(text: str, suffix: str) -> str:
    if suffix in {".bicep", ".bicepparam"}:
        no_block = re.sub(r"/\*[\s\S]*?\*/", _keep_newlines, text)
        return re.sub(r"(?m)//.*$", "", no_block)
    if suffix in {".tf", ".tfvars"}:
        no_block = re.sub(r"/\*[\s\S]*?\*/", _keep_newlines, text)
        no_slash = re.sub(r"(?m)//.*$", "", no_block)
        return re.sub(r"(?m)#.*$", "", no_slash)
    if suffix in {".yml", ".yaml"}:
        return re.sub(r"(?m)^\s*#.*$|(?<=\s)#.*$", "", text)
    return text


def scan_static_iac_and_cicd(
    workspace_root: Path,
    iac_paths: list[str],
    timestamp: str,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Read-only, secret-safe scan of authorized static IaC and CI/CD paths."""
    resolved_ws = workspace_root.resolve(strict=True)
    seen_files: set[str] = set()
    bicep_files: list[str] = []
    tf_files: list[str] = []
    pipeline_files: list[str] = []
    bicep_resources = 0
    bicep_modules = 0
    tf_resources = 0
    tf_modules = 0
    declared: list[dict[str, Any]] = []
    signals = {
        "avm_modules": False,
        "https_or_tls": False,
        "private_networking": False,
        "rbac_or_entra_auth": False,
        "zone_redundancy": False,
        "key_vault_references": False,
        "inline_key_access_pattern": False,
        "cicd_iac_validation": False,
        "cicd_deployment_gates": False,
        "cicd_security_scanning": False,
        "cicd_load_testing": False,
    }
    signal_sources: dict[str, str] = {}

    def declare(rel: str, text: str, match: re.Match[str], symbol: str, kind: str) -> None:
        line = text.count("\n", 0, match.start()) + 1
        declared.append({"file": rel, "line": line, "symbol": symbol, "type": kind})

    def inspect_file(file_path: Path) -> None:
        nonlocal bicep_resources, bicep_modules, tf_resources, tf_modules
        if file_path.is_symlink() or not file_path.is_file():
            return
        try:
            if file_path.stat().st_size > MAX_STATIC_FILE_BYTES:
                return
            rel_path = file_path.resolve().relative_to(resolved_ws)
            if any(part in IGNORED_STATIC_DIRS for part in rel_path.parts):
                return
            rel = rel_path.as_posix()
            if rel in seen_files:
                return
            seen_files.add(rel)
            raw_text = file_path.read_text(encoding="utf-8", errors="ignore")
        except OSError, ValueError:
            return
        suffix = file_path.suffix.lower()
        cleaned = strip_static_comments(raw_text, suffix)
        low = cleaned.lower()
        if suffix in {".bicep", ".bicepparam"}:
            bicep_files.append(rel)
            for match in re.finditer(r"(?m)^[ \t]*resource\s+([A-Za-z_]\w*)\s+'([^'@]+)", cleaned):
                declare(rel, cleaned, match, match[1], match[2])
                bicep_resources += 1
            bicep_modules += len(re.findall(r"(?m)^\s*module\s+[A-Za-z_]\w*\s+'", cleaned))
            if "br/public:avm/" in low or "mcr.microsoft.com/bicep/avm/" in low:
                signals["avm_modules"] = True
            if re.search(r"\b(?:httpsonly|supportshttpstrafficonly)\s*:\s*true\b", low) or re.search(
                r"\b(?:min|minimum|minimal)tlsversion\s*:\s*'(?:1\.[23]|tls1_[23])'", low
            ):
                signals["https_or_tls"] = True
            if "microsoft.network/privateendpoints" in low or re.search(r"\bpublicnetworkaccess\s*:\s*'disabled'", low):
                signals["private_networking"] = True
            if re.search(
                r"\b(?:enablerbacauthorization|azureadonlyauthentication|disablesharedkeyaccess)\s*:\s*true\b", low
            ) or re.search(r"\ballowsharedkeyaccess\s*:\s*false\b", low):
                signals["rbac_or_entra_auth"] = True
            if re.search(r"\bzoneredundant\s*:\s*true\b", low) or re.search(r"\bzones\s*:\s*\[\s*['\"123]", low):
                signals["zone_redundancy"] = True
            if "@microsoft.keyvault(" in low or ".getsecret(" in low:
                signals["key_vault_references"] = True
                signal_sources.setdefault("key_vault_references", rel)
            if re.search(r"\.(?:listkeys|listcredentials|listaccountkeys)\s*\(", low):
                signals["inline_key_access_pattern"] = True
                signal_sources.setdefault("inline_key_access_pattern", rel)
        elif suffix in {".tf", ".tfvars"}:
            tf_files.append(rel)
            for match in re.finditer(r'(?m)^[ \t]*resource\s+"([^"]+)"\s+"([^"]+)"', cleaned):
                declare(rel, cleaned, match, match[2], match[1])
                tf_resources += 1
            tf_modules += len(re.findall(r'(?m)^\s*module\s+"[^"]+"', cleaned))
            if "azure/avm-" in low:
                signals["avm_modules"] = True
            if re.search(r"\bhttps_only_enabled\s*=\s*true\b", low) or re.search(
                r'\bmin(?:imum)?_tls_version\s*=\s*"(?:1\.[23]|tls1_[23])"', low
            ):
                signals["https_or_tls"] = True
            if "azurerm_private_endpoint" in low or re.search(r"\bpublic_network_access_enabled\s*=\s*false\b", low):
                signals["private_networking"] = True
            if re.search(
                r"\b(?:enable_rbac_authorization|rbac_authorization_enabled|azuread_authentication_only)\s*=\s*true\b",
                low,
            ) or re.search(r"\bshared_access_key_enabled\s*=\s*false\b", low):
                signals["rbac_or_entra_auth"] = True
            if re.search(r"\bzone_redundant\s*=\s*true\b", low) or re.search(r"\bzones\s*=\s*\[\s*['\"123]", low):
                signals["zone_redundancy"] = True
            if "@microsoft.keyvault(" in low or "azurerm_key_vault_secret" in low:
                signals["key_vault_references"] = True
                signal_sources.setdefault("key_vault_references", rel)
            if re.search(r"\.(?:primary_access_key|primary_connection_string|admin_password)\b", low):
                signals["inline_key_access_pattern"] = True
                signal_sources.setdefault("inline_key_access_pattern", rel)
        elif suffix in {".yml", ".yaml"} and (
            ("jobs:" in low and "runs-on:" in low) or ("stages:" in low and "trigger:" in low)
        ):
            pipeline_files.append(rel)
            signal_sources.setdefault("pipeline", rel)
            if any(
                tok in low
                for tok in (
                    "bicep build",
                    "bicep lint",
                    "what-if",
                    "terraform validate",
                    "terraform plan",
                    "azd provision",
                    "azd up",
                    "azd deploy",
                )
            ):
                signals["cicd_iac_validation"] = True
                signal_sources.setdefault("cicd_iac_validation", rel)
            if re.search(r"(?m)^\s*environment\s*:", low) or re.search(
                r"\b(?:health[-_\s]?check|smoke[-_\s]?test|readiness[-_\s]?probe|rollout)\b", low
            ):
                signals["cicd_deployment_gates"] = True
                signal_sources.setdefault("cicd_deployment_gates", rel)
            if any(
                tok in low
                for tok in ("codeql", "gitleaks", "trivy", "checkov", "tfsec", "dependabot", "azqr", "secret-scan")
            ):
                signals["cicd_security_scanning"] = True
                signal_sources.setdefault("cicd_security_scanning", rel)
            if any(tok in low for tok in ("azure/load-testing", "k6 ", "locust", "jmeter")):
                signals["cicd_load_testing"] = True
                signal_sources.setdefault("cicd_load_testing", rel)

    for iac_rel in iac_paths:
        target = safe_workspace_path(resolved_ws, iac_rel)
        if not target.exists():
            continue
        if target.is_file():
            inspect_file(target)
        elif target.is_dir():
            for child in sorted(target.rglob("*")):
                try:
                    rel_parts = child.relative_to(resolved_ws).parts
                except ValueError:
                    continue
                if any(part in IGNORED_STATIC_DIRS for part in rel_parts):
                    continue
                inspect_file(child)

    suggestions: list[dict[str, Any]] = []
    has_iac_files = bool(bicep_files or tf_files)
    sorted_pipelines = sorted(set(pipeline_files))
    if has_iac_files and sorted_pipelines:
        both_gates = signals["cicd_iac_validation"] and signals["cicd_deployment_gates"]
        value = (
            "All changes ship via CI/CD pipelines with IaC and automated health gates"
            if both_gates
            else "CI/CD pipelines for app or IaC with manual promotion checks"
        )
        src = (
            signal_sources.get("cicd_deployment_gates")
            or signal_sources.get("cicd_iac_validation")
            or sorted_pipelines[0]
        )
        suggestions.append(
            {
                "input_id": "deployment_release_practices",
                "value": value,
                "provenance": "iac",
                "confidence": "observed",
                "source": src,
                "observed_at": timestamp,
            }
        )
    if signals["cicd_security_scanning"] and sorted_pipelines:
        suggestions.append(
            {
                "input_id": "security_sdlc_practices",
                "value": "Automated secret and dependency scanning in CI; manual reviews ad-hoc",
                "provenance": "iac",
                "confidence": "observed",
                "source": signal_sources.get("cicd_security_scanning", sorted_pipelines[0]),
                "observed_at": timestamp,
            }
        )
    if signals["cicd_load_testing"] and sorted_pipelines:
        suggestions.append(
            {
                "input_id": "performance_testing_practices",
                "value": "Automated load testing against targets with proactive capacity forecasting",
                "provenance": "iac",
                "confidence": "observed",
                "source": signal_sources.get("cicd_load_testing", sorted_pipelines[0]),
                "observed_at": timestamp,
            }
        )

    summary = {
        "collected_at": timestamp,
        "scoped_paths": list(iac_paths),
        "bicep_files": sorted(set(bicep_files)),
        "terraform_files": sorted(set(tf_files)),
        "pipeline_files": sorted(set(pipeline_files)),
        "counts": {
            "bicep_file_count": len(set(bicep_files)),
            "terraform_file_count": len(set(tf_files)),
            "pipeline_file_count": len(set(pipeline_files)),
            "bicep_resource_count": bicep_resources,
            "bicep_module_count": bicep_modules,
            "terraform_resource_count": tf_resources,
            "terraform_module_count": tf_modules,
        },
        "declared_resources": declared,
        "signals": signals,
        "suggested_practice_inputs": suggestions,
    }
    return summary, suggestions


def parse_metric_summaries(raw_stdout: str) -> tuple[list[dict[str, Any]] | None, str | None]:
    try:
        parsed = json.loads(raw_stdout)
    except json.JSONDecodeError:
        return None, "malformed_metrics_json"
    values = parsed.get("value") if isinstance(parsed, dict) else None
    if not isinstance(values, list):
        return None, "unexpected_metrics_container"
    summaries: list[dict[str, Any]] = []
    for metric in values:
        if not isinstance(metric, dict):
            continue
        name_obj = metric.get("name")
        metric_name = name_obj.get("value") if isinstance(name_obj, dict) else str(name_obj or "")
        unit = str(metric.get("unit") or "")
        averages: list[float] = []
        maximums: list[float] = []
        totals: list[float] = []
        for ts in metric.get("timeseries") or []:
            if not isinstance(ts, dict):
                continue
            for point in ts.get("data") or []:
                if not isinstance(point, dict):
                    continue
                avg = point.get("average")
                mx = point.get("maximum")
                tot = point.get("total")
                if isinstance(avg, (int, float)) and not isinstance(avg, bool):
                    averages.append(float(avg))
                if isinstance(mx, (int, float)) and not isinstance(mx, bool):
                    maximums.append(float(mx))
                if isinstance(tot, (int, float)) and not isinstance(tot, bool):
                    totals.append(float(tot))
        sample_count = max(len(averages), len(maximums), len(totals))
        summaries.append(
            {
                "metric": metric_name,
                "unit": unit,
                "status": "observed" if sample_count > 0 else "empty_timeseries",
                "sample_count": sample_count,
                "average": round(sum(averages) / len(averages), 4) if averages else None,
                "maximum": round(max(maximums), 4) if maximums else None,
                "total": round(sum(totals), 4) if totals else None,
            }
        )
    return summaries, None


def parse_diag_settings(raw_stdout: str) -> tuple[list[dict[str, Any]] | None, str | None]:
    try:
        parsed = json.loads(raw_stdout)
    except json.JSONDecodeError:
        return None, "Malformed diagnostic-settings JSON"
    items = parsed.get("value") if isinstance(parsed, dict) else parsed
    if not isinstance(items, list):
        return None, "Unexpected diagnostic-settings container"
    sanitized: list[dict[str, Any]] = []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        logs = entry.get("logs") or []
        metrics = entry.get("metrics") or []
        has_eh = (
            bool(entry.get("eventHubRuleConfigured"))
            if "eventHubRuleConfigured" in entry
            else bool(entry.get("eventHubAuthorizationRuleId"))
        )
        sanitized.append(
            {
                "name": entry.get("name"),
                "workspaceId": entry.get("workspaceId"),
                "storageAccountId": entry.get("storageAccountId"),
                "eventHubAuthorizationRuleId": has_eh,
                "enabled_log_count": sum(1 for item in logs if isinstance(item, dict) and item.get("enabled") is True),
                "enabled_metric_count": sum(
                    1 for item in metrics if isinstance(item, dict) and item.get("enabled") is True
                ),
            }
        )
    return sanitized, None


def collect_assessment_evidence(
    project_root: Path,
    scope_request: dict[str, Any],
    *,
    runner: Runner = default_runner,
    collected_at: str | None = None,
    max_diag_targets: int = 100,
    max_metric_targets: int = 100,
) -> dict[str, Any]:
    if max_diag_targets < 1 or max_metric_targets < 1:
        raise ValueError("max_diag_targets and max_metric_targets must be >= 1")
    timestamp = collected_at or iso_now()
    scope = scope_request["scope"]
    categories: list[str] = list(scope["categories"])
    azure_scopes: list[str] = list(scope.get("azure_scopes", []))
    iac_paths: list[str] = list(scope.get("iac_paths", []))
    rg_attr: dict[str, list[str]] | None = scope.get("rg_attribution")
    excluded_rgs = list((rg_attr or {}).get("excluded_rgs", []))

    if rg_attr and azure_scopes:
        approved_subs = {parse_azure_scope(raw)[0] for raw in azure_scopes}
        seen_expanded: set[str] = set()
        for bucket in ("workload_rgs", "shared_rgs", "excluded_rgs"):
            for entry in rg_attr.get(bucket, []):
                low = entry.lower()
                if low.startswith("/subscriptions/"):
                    parts = low.split("/")
                    if len(parts) != 5 or parts[3] != "resourcegroups" or parts[2] not in approved_subs:
                        raise ValueError(f"Invalid or out-of-scope rg_attribution entry: {entry}")
                    expanded = {f"/subscriptions/{parts[2]}/resourcegroups/{parts[4]}"}
                else:
                    expanded = {f"/subscriptions/{sub}/resourcegroups/{low}" for sub in approved_subs}
                if seen_expanded & expanded:
                    raise ValueError("rg_attribution buckets must contain unique, pairwise-disjoint resource groups")
                seen_expanded.update(expanded)
    for raw in azure_scopes:
        sub_check, rg_check = parse_azure_scope(raw)
        if rg_check and rg_bucket(sub_check, rg_check, rg_attr) == "excluded":
            raise ValueError(f"Explicitly authorized RG scope {raw} cannot be listed in excluded_rgs")

    checks: list[dict[str, str]] = []
    inventories: list[dict[str, Any]] = []
    topology_obs: list[dict[str, Any]] = []
    config_obs: list[dict[str, Any]] = []
    extended_obs: list[dict[str, Any]] = []
    advisor_obs: list[dict[str, Any]] = []
    defender_obs: list[dict[str, Any]] = []
    operations_obs: list[dict[str, Any]] = []
    recovery_obs: list[dict[str, Any]] = []
    metrics_obs: list[dict[str, Any]] = []
    policy_obs: list[dict[str, Any]] = []
    discovered_items: list[dict[str, Any]] = []

    resolved_project = project_root.resolve(strict=True)
    workspace_root = resolved_project.parents[1] if resolved_project.parent.name == "agent-output" else resolved_project
    validated_iac_targets = {iac_rel: safe_workspace_path(workspace_root, iac_rel) for iac_rel in iac_paths}
    static_iac_summary: dict[str, Any] | None = None
    if iac_paths:
        static_iac_summary, static_suggestions = scan_static_iac_and_cicd(workspace_root, iac_paths, timestamp)
        discovered_items.extend(static_suggestions)
    for iac_rel in iac_paths:
        iac_target = validated_iac_targets[iac_rel]
        exists = iac_target.exists() and not iac_target.is_symlink()
        for category in categories:
            if category == "billing":
                checks.append(
                    {
                        "category": category,
                        "scope": iac_rel,
                        "status": "not_applicable",
                        "evidence": "Static IaC path does not carry live Azure Cost Management billing.",
                    }
                )
            elif exists:
                checks.append(
                    {
                        "category": category,
                        "scope": iac_rel,
                        "status": "declared",
                        "evidence": f"Static IaC scope verified at {iac_rel} ({timestamp}).",
                    }
                )
            else:
                checks.append(
                    {
                        "category": category,
                        "scope": iac_rel,
                        "status": "unknown",
                        "evidence": f"Declared IaC path {iac_rel} was not readable at {timestamp}.",
                    }
                )

    non_billing_azure = [cat for cat in categories if cat != "billing"]
    arg_inventory_categories = {"configuration", "topology", "operations", "recovery", "utilization"}
    needs_arg_inventory = bool(set(categories) & arg_inventory_categories)
    include_config_scalars = "configuration" in categories
    try:
        end_dt = datetime.fromisoformat(timestamp.replace("Z", "+00:00")).astimezone(UTC)
    except ValueError:
        end_dt = datetime.now(UTC)
    metrics_end = end_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    metrics_start = (end_dt - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def collect_single_scope(raw_scope: str) -> dict[str, Any]:
        scope_checks: list[dict[str, str]] = []
        scope_inventories: list[dict[str, Any]] = []
        scope_topology: list[dict[str, Any]] = []
        scope_config: list[dict[str, Any]] = []
        scope_extended: list[dict[str, Any]] = []
        scope_advisor: list[dict[str, Any]] = []
        scope_defender: list[dict[str, Any]] = []
        scope_ops: list[dict[str, Any]] = []
        scope_rec: list[dict[str, Any]] = []
        scope_metrics: list[dict[str, Any]] = []
        scope_policy: list[dict[str, Any]] = []
        scope_discovered: list[dict[str, Any]] = []

        sub_id, rg_name = parse_azure_scope(raw_scope)
        probe_url = (
            f"https://management.azure.com/subscriptions/{sub_id}/resourceGroups/{rg_name}?api-version=2022-12-01"
            if rg_name
            else f"https://management.azure.com/subscriptions/{sub_id}?api-version=2022-12-01"
        )
        probe_query = (
            "{id:id,location:location,provisioningState:properties.provisioningState}"
            if rg_name
            else "{subscriptionId:subscriptionId,displayName:displayName,tenantId:tenantId,state:state}"
        )
        scope_check_cmd = [
            "az",
            "rest",
            "--method",
            "get",
            "--url",
            probe_url,
            "--query",
            probe_query,
            "-o",
            "json",
        ]
        code, stdout, stderr = runner(scope_check_cmd)
        if code != 0:
            reason = redact_error_text(stderr)
            status = "denied" if "authorization" in stderr.lower() or "403" in stderr else "unknown"
            if needs_arg_inventory:
                scope_inventories.append(
                    {
                        "scope": raw_scope,
                        "subscription_id": sub_id,
                        "subscription_name": None,
                        "resource_group": rg_name,
                        "complete": False,
                        "count": 0,
                        "resources": [],
                        "error": reason,
                    }
                )
            for cat in non_billing_azure:
                scope_checks.append(
                    {
                        "category": cat,
                        "scope": raw_scope,
                        "status": status,
                        "evidence": f"Scope access probe failed ({reason}).",
                    }
                )
            if "billing" in categories:
                scope_checks.append(
                    {
                        "category": "billing",
                        "scope": raw_scope,
                        "status": "unknown",
                        "evidence": "Billing evidence is collected separately in contracts/03-cost-management.json.",
                    }
                )
            return {
                "checks": scope_checks,
                "inventories": scope_inventories,
                "topology": scope_topology,
                "config": scope_config,
                "extended": scope_extended,
                "advisor": scope_advisor,
                "defender": scope_defender,
                "ops": scope_ops,
                "recovery": scope_rec,
                "metrics": scope_metrics,
                "policy": scope_policy,
                "discovered": scope_discovered,
            }

        sub_display_name: str | None = None
        try:
            probe_doc = json.loads(stdout)
            if isinstance(probe_doc, dict) and isinstance(probe_doc.get("displayName"), str):
                cleaned_name = probe_doc["displayName"].strip()
                if cleaned_name:
                    sub_display_name = cleaned_name
        except json.JSONDecodeError:
            pass

        where_clause = kql_scope_filter(sub_id, rg_name, excluded_rgs)
        inv_rows: list[dict[str, Any]] = []
        inv_complete = False
        inv_note = ""
        if needs_arg_inventory:
            before_count, count_err = arg_count(runner, sub_id, where_clause)
            extra_projection = (
                ", skuName=tostring(sku.name), skuTier=tostring(sku.tier), resourceKind=tostring(['kind']), "
                "availabilityZones=tostring(zones), identityType=tostring(identity.type), "
                "hasOwnerTag=(isnotempty(tostring(tags['Owner'])) or isnotempty(tostring(tags['owner']))), "
                "hasEnvTag=(isnotempty(tostring(tags['Environment'])) or isnotempty(tostring(tags['environment'])) or isnotempty(tostring(tags['env']))), "
                "hasCostCenterTag=(isnotempty(tostring(tags['CostCenter'])) or isnotempty(tostring(tags['costCenter'])) or isnotempty(tostring(tags['cost-center'])))"
                if include_config_scalars
                else ""
            )
            inv_query = (
                f"Resources | where {where_clause} "
                f"| project id, name, type, location, subscriptionId, resourceGroup{extra_projection} "
                "| order by id asc"
            )
            inv_rows, pages, inv_err = run_arg_paginated(runner, sub_id, inv_query)
            after_count, after_err = arg_count(runner, sub_id, where_clause)
            unique_ids = {row.get("id", "").lower() for row in inv_rows if row.get("id")}
            inv_complete = (
                count_err is None
                and inv_err is None
                and after_err is None
                and before_count == after_count == len(inv_rows) == len(unique_ids)
            )
            for row in inv_rows:
                row["rg_role"] = rg_bucket(sub_id, str(row.get("resourceGroup", "")), rg_attr)
                item_record: dict[str, Any] = {
                    "id": row.get("id"),
                    "name": row.get("name"),
                    "type": row.get("type"),
                    "location": row.get("location"),
                    "subscription": sub_id,
                    "subscription_name": sub_display_name,
                    "resource_group": row.get("resourceGroup"),
                    "rg_role": row["rg_role"],
                    "provenance": "azure-arg",
                    "confidence": "observed",
                    "observed_at": timestamp,
                }
                if include_config_scalars:
                    item_record["sku"] = row.get("skuName") or row.get("skuTier") or None
                scope_discovered.append(item_record)
            rg_summary: dict[str, dict[str, Any]] = {}
            for row in inv_rows:
                rgn = str(row.get("resourceGroup", ""))
                entry = rg_summary.setdefault(rgn, {"count": 0, "role": row.get("rg_role", "workload")})
                entry["count"] += 1
            inv_note = inv_err or count_err or after_err or "Reconciled paginated ARG inventory"
            scope_inventories.append(
                {
                    "scope": raw_scope,
                    "subscription_id": sub_id,
                    "subscription_name": sub_display_name,
                    "resource_group": rg_name,
                    "complete": inv_complete,
                    "pages": pages,
                    "count": len(inv_rows),
                    "nextLink": None if inv_complete else "incomplete_or_unreconciled",
                    "resource_groups": rg_summary,
                    "resources": inv_rows,
                    "note": inv_note,
                }
            )

        if "topology" in categories:
            mv_limit = 1000
            topo_base_query = (
                f"Resources | where {where_clause} and type in~ ("
                "'microsoft.network/virtualnetworks','microsoft.network/privateendpoints',"
                "'microsoft.network/privatednszones','microsoft.network/privatednszones/virtualnetworklinks',"
                "'microsoft.network/azurefirewalls','microsoft.network/bastionhosts',"
                "'microsoft.network/applicationgateways','microsoft.network/networkinterfaces',"
                "'microsoft.network/networksecuritygroups') "
                "| project id, name, type, resourceGroup, location, skuName=tostring(sku.name), "
                "addressPrefixesCount=array_length(properties.addressSpace.addressPrefixes), "
                "firstAddressPrefix=tostring(properties.addressSpace.addressPrefixes[0]), "
                "subnetCount=array_length(properties.subnets), "
                "peeringCount=array_length(properties.virtualNetworkPeerings), "
                "peConnectionCount=array_length(properties.privateLinkServiceConnections), "
                "securityRuleCount=array_length(properties.securityRules), "
                "peSubnetId=tostring(properties.subnet.id), "
                "ipConfigSubnetId=tostring(properties.ipConfigurations[0].properties.subnet.id), "
                "vnetLinkState=tostring(properties.virtualNetworkLinkState), "
                "linkedVnetId=tostring(properties.virtualNetwork.id) | order by id asc"
            )
            subnet_query = (
                f"Resources | where {where_clause} and type =~ 'microsoft.network/virtualnetworks' "
                f"| mv-expand subnet=properties.subnets limit {mv_limit} "
                "| project vnetId=id, vnetName=name, resourceGroup, "
                "subnetName=tostring(subnet.name), "
                "addressPrefix=coalesce(tostring(subnet.properties.addressPrefix), tostring(subnet.properties.addressPrefixes[0])), "
                "nsgId=tostring(subnet.properties.networkSecurityGroup.id), "
                "routeTableId=tostring(subnet.properties.routeTable.id), "
                "delegationService=tostring(subnet.properties.delegations[0].properties.serviceName) "
                "| order by vnetId asc, subnetName asc"
            )
            peering_query = (
                f"Resources | where {where_clause} and type =~ 'microsoft.network/virtualnetworks' "
                f"| mv-expand peering=properties.virtualNetworkPeerings limit {mv_limit} "
                "| project vnetId=id, vnetName=name, resourceGroup, "
                "peeringName=tostring(peering.name), "
                "peeringState=tostring(peering.properties.peeringState), "
                "remoteVnetId=tostring(peering.properties.remoteVirtualNetwork.id), "
                "allowForwardedTraffic=tobool(peering.properties.allowForwardedTraffic), "
                "useRemoteGateways=tobool(peering.properties.useRemoteGateways) "
                "| order by vnetId asc, peeringName asc"
            )
            pe_conn_query = (
                f"Resources | where {where_clause} and type =~ 'microsoft.network/privateendpoints' "
                f"| mv-expand conn=properties.privateLinkServiceConnections limit {mv_limit} "
                "| project peId=id, peName=name, resourceGroup, "
                "subnetId=tostring(properties.subnet.id), "
                "targetResourceId=tostring(conn.properties.privateLinkServiceId), "
                "groupId=tostring(conn.properties.groupIds[0]), "
                "connectionStatus=tostring(conn.properties.privateLinkServiceConnectionState.status) "
                "| order by peId asc"
            )
            nsg_rule_query = (
                f"Resources | where {where_clause} and type =~ 'microsoft.network/networksecuritygroups' "
                f"| mv-expand rule=properties.securityRules limit {mv_limit} "
                "| project nsgId=id, nsgName=name, resourceGroup, "
                "ruleName=tostring(rule.name), "
                "direction=tostring(rule.properties.direction), "
                "access=tostring(rule.properties.access), "
                "protocol=tostring(rule.properties.protocol), "
                "sourcePrefix=tostring(rule.properties.sourceAddressPrefix), "
                "sourcePrefixes=tostring(rule.properties.sourceAddressPrefixes), "
                "destPort=tostring(rule.properties.destinationPortRange), "
                "destPorts=tostring(rule.properties.destinationPortRanges), "
                "priority=toint(rule.properties.priority) "
                "| order by nsgId asc, priority asc"
            )
            topo_rows, _, topo_err = run_arg_paginated(runner, sub_id, topo_base_query)
            subnet_rows, _, sub_err = run_arg_paginated(runner, sub_id, subnet_query)
            peering_rows, _, peer_err = run_arg_paginated(runner, sub_id, peering_query)
            pe_conn_rows, _, pe_err = run_arg_paginated(runner, sub_id, pe_conn_query)
            nsg_rule_rows, _, nsg_err = run_arg_paginated(runner, sub_id, nsg_rule_query)
            subnet_by_vnet: dict[str, int] = {}
            for srow in subnet_rows:
                vid = str(srow.get("vnetId") or "").lower()
                if vid:
                    subnet_by_vnet[vid] = subnet_by_vnet.get(vid, 0) + 1
            peering_by_vnet: dict[str, int] = {}
            for prow in peering_rows:
                vid = str(prow.get("vnetId") or "").lower()
                if vid:
                    peering_by_vnet[vid] = peering_by_vnet.get(vid, 0) + 1
            conn_by_pe: dict[str, int] = {}
            for crow in pe_conn_rows:
                pid = str(crow.get("peId") or "").lower()
                if pid:
                    conn_by_pe[pid] = conn_by_pe.get(pid, 0) + 1
            rule_by_nsg: dict[str, int] = {}
            wildcard_inbound_allow_count = 0
            for rrow in nsg_rule_rows:
                nid = str(rrow.get("nsgId") or "").lower()
                if nid:
                    rule_by_nsg[nid] = rule_by_nsg.get(nid, 0) + 1
                if (
                    str(rrow.get("direction") or "").lower() == "inbound"
                    and str(rrow.get("access") or "").lower() == "allow"
                ):
                    candidates = [str(rrow.get("sourcePrefix") or "").strip().lower()]
                    raw_prefixes = rrow.get("sourcePrefixes")
                    if isinstance(raw_prefixes, str) and raw_prefixes.strip().startswith("["):
                        try:
                            parsed_prefixes = json.loads(raw_prefixes)
                            if isinstance(parsed_prefixes, list):
                                candidates.extend(str(p).strip().lower() for p in parsed_prefixes)
                        except json.JSONDecodeError:
                            pass
                    if any(cand in WILDCARD_SOURCES for cand in candidates):
                        wildcard_inbound_allow_count += 1
            overflow_err: str | None = None
            for trow in topo_rows:
                rid = str(trow.get("id") or "").lower()
                sc = trow.get("subnetCount")
                pc = trow.get("peeringCount")
                cc = trow.get("peConnectionCount")
                rc = trow.get("securityRuleCount")
                if (
                    (type(sc) is int and sc > subnet_by_vnet.get(rid, 0))
                    or (type(pc) is int and pc > peering_by_vnet.get(rid, 0))
                    or (type(cc) is int and cc > conn_by_pe.get(rid, 0))
                    or (type(rc) is int and rc > rule_by_nsg.get(rid, 0))
                ):
                    overflow_err = "mv-expand child element count truncated or unreconciled against parent array_length"
                    break
            combined_topo_err = topo_err or sub_err or peer_err or pe_err or nsg_err or overflow_err
            scope_topology.append(
                {
                    "scope": raw_scope,
                    "count": len(topo_rows),
                    "items": topo_rows,
                    "subnets": subnet_rows,
                    "peerings": peering_rows,
                    "private_endpoint_connections": pe_conn_rows,
                    "nsg_rules": nsg_rule_rows,
                    "wildcard_inbound_allow_count": wildcard_inbound_allow_count,
                    "error": combined_topo_err,
                }
            )
            scope_checks.append(
                {
                    "category": "topology",
                    "scope": raw_scope,
                    "status": "observed" if inv_complete and combined_topo_err is None else "unknown",
                    "evidence": (
                        f"Collected {len(topo_rows)} scalar network/DNS/NSG/NIC records, {len(subnet_rows)} subnets, "
                        f"{len(peering_rows)} peerings, {len(pe_conn_rows)} private-endpoint bindings, and "
                        f"{len(nsg_rule_rows)} NSG rules in _meta/scalar-topology.json."
                        if combined_topo_err is None
                        else f"Topology projection incomplete: {combined_topo_err}."
                    ),
                }
            )

        if "configuration" in categories:
            cfg_query = (
                f"Resources | where {where_clause} "
                "| project id, name, type, resourceGroup, location, skuName=tostring(sku.name), "
                "skuTier=tostring(sku.tier), resourceKind=tostring(['kind']), "
                "availabilityZones=tostring(zones), identityType=tostring(identity.type), "
                "httpsOnly=tobool(properties.httpsOnly), "
                "http20Enabled=tobool(properties.siteConfig.http20Enabled), "
                "minTlsVersion=tostring(properties.siteConfig.minTlsVersion), "
                "ftpsState=tostring(properties.siteConfig.ftpsState), "
                "alwaysOn=tobool(properties.siteConfig.alwaysOn), "
                "healthCheckPath=tostring(properties.siteConfig.healthCheckPath), "
                "linuxFxVersion=tostring(properties.siteConfig.linuxFxVersion), "
                "netFrameworkVersion=tostring(properties.siteConfig.netFrameworkVersion), "
                "acrUseManagedIdentityCreds=tobool(properties.siteConfig.acrUseManagedIdentityCreds), "
                "keyVaultRefIdentity=tostring(properties.keyVaultReferenceIdentity), "
                "publicNetworkAccess=coalesce(tostring(properties.publicNetworkAccess), tostring(properties.network.publicNetworkAccess)), "
                "vnetSubnetId=coalesce(tostring(properties.virtualNetworkSubnetId), tostring(properties.network.delegatedSubnetResourceId)), "
                "vnetRouteAllEnabled=tobool(properties.vnetRouteAllEnabled), "
                "zoneRedundant=tobool(properties.zoneRedundant), "
                "storageHttpsOnly=tobool(properties.supportsHttpsTrafficOnly), "
                "storageMinTls=tostring(properties.minimumTlsVersion), "
                "storageAllowBlobPublic=tobool(properties.allowBlobPublicAccess), "
                "storageAllowSharedKey=tobool(properties.allowSharedKeyAccess), "
                "storageNetworkDefaultAction=tostring(properties.networkAcls.defaultAction), "
                "sqlMinTls=tostring(properties.minimalTlsVersion), "
                "sqlStorageAccountType=tostring(properties.storageAccountType), "
                "sqlBackupRedundancy=tostring(properties.requestedBackupStorageRedundancy), "
                "sqlCurrentBackupRedundancy=tostring(properties.currentBackupStorageRedundancy), "
                "sqlLicenseType=tostring(properties.licenseType), "
                "sqlVCores=toint(properties.vCores), "
                "sqlStorageSizeInGB=toint(properties.storageSizeInGB), "
                "sqlPublicDataEndpointEnabled=tobool(properties.publicDataEndpointEnabled), "
                "entraOnlySql=tobool(properties.administrators.azureADOnlyAuthentication), "
                "pgEntraAuth=tostring(properties.authConfig.activeDirectoryAuth), "
                "pgPasswordAuth=tostring(properties.authConfig.passwordAuth), "
                "pgHaMode=tostring(properties.highAvailability.mode), "
                "pgGeoBackup=tostring(properties.backup.geoRedundantBackup), "
                "redisEnableNonSslPort=tobool(properties.enableNonSslPort), "
                "redisMinTlsVersion=tostring(properties.minimumTlsVersion), "
                "redisDisableAccessKeyAuth=tobool(properties.disableAccessKeyAuthentication), "
                "aksPrivateCluster=tobool(properties.apiServerAccessProfile.enablePrivateCluster), "
                "aksEnableRbac=tobool(properties.enableRBAC), "
                "aksDisableLocalAccounts=tobool(properties.disableLocalAccounts), "
                "aksVersion=tostring(properties.kubernetesVersion), "
                "aksAgentPools=tostring(properties.agentPoolProfiles), "
                "acaExternalIngress=tobool(properties.configuration.ingress.external), "
                "acaAllowInsecure=tobool(properties.configuration.ingress.allowInsecure), "
                "kvRbac=tobool(properties.enableRbacAuthorization), "
                "kvSoftDelete=tobool(properties.enableSoftDelete), "
                "kvPurgeProtection=tobool(properties.enablePurgeProtection), "
                "kvSoftDeleteRetentionDays=toint(properties.softDeleteRetentionInDays), "
                "kvNetworkDefaultAction=tostring(properties.networkAcls.defaultAction), "
                "acrAdminEnabled=tobool(properties.adminUserEnabled), "
                "acrNetworkBypass=tostring(properties.networkRuleBypassOptions), "
                "sbDisableLocalAuth=tobool(properties.disableLocalAuth), "
                "sbMinTls=tostring(properties.minimumTlsVersion), "
                "cosmosMinTls=tostring(properties.minimalTlsVersion), "
                "aiDisableLocalAuth=tobool(properties.DisableLocalAuth), "
                "apimTls10=tostring(properties.customProperties['Microsoft.WindowsAzure.ApiManagement.Gateway.Security.Protocols.Tls10']), "
                "apimTls11=tostring(properties.customProperties['Microsoft.WindowsAzure.ApiManagement.Gateway.Security.Protocols.Tls11']), "
                "arcStatus=tostring(properties.status) | order by id asc"
            )
            waf_compute_query = (
                f"Resources | where {where_clause} and type in~ ("
                "'microsoft.network/applicationgateways',"
                "'microsoft.network/applicationgatewaywebapplicationfirewallpolicies',"
                "'microsoft.network/frontdoorwebapplicationfirewallpolicies',"
                "'microsoft.network/firewallpolicies',"
                "'microsoft.network/virtualnetworks',"
                "'microsoft.network/publicipaddresses',"
                "'microsoft.network/loadbalancers',"
                "'microsoft.network/networkinterfaces',"
                "'microsoft.network/networkwatchers/flowlogs',"
                "'microsoft.cdn/profiles',"
                "'microsoft.compute/disks',"
                "'microsoft.compute/snapshots',"
                "'microsoft.compute/virtualmachines',"
                "'microsoft.web/serverfarms') "
                "| project id, name, type, resourceGroup, location, skuName=tostring(sku.name), "
                "skuTier=tostring(sku.tier), skuCapacity=toint(sku.capacity), "
                "appGwWafEnabled=tobool(properties.webApplicationFirewallConfiguration.enabled), "
                "appGwWafMode=tostring(properties.webApplicationFirewallConfiguration.firewallMode), "
                "appGwFirewallPolicyId=tostring(properties.firewallPolicy.id), "
                "appGwMinTls=tostring(properties.sslPolicy.minProtocolVersion), "
                "wafPolicyMode=tostring(properties.policySettings.mode), "
                "wafPolicyState=coalesce(tostring(properties.policySettings.state), tostring(properties.policySettings.enabledState)), "
                "wafManagedRules=tostring(properties.managedRules.managedRuleSets), "
                "fwIdpsMode=tostring(properties.intrusionDetection.mode), "
                "vnetDdosEnabled=tobool(properties.enableDdosProtection), "
                "pipAttached=isnotempty(tostring(properties.ipConfiguration.id)), "
                "nicAttachedVm=isnotempty(tostring(properties.virtualMachine.id)), "
                "nicAttachedPe=isnotempty(tostring(properties.privateEndpoint.id)), "
                "nicHasPublicIp=isnotempty(tostring(properties.ipConfigurations[0].properties.publicIPAddress.id)), "
                "nicVmId=tostring(properties.virtualMachine.id), "
                "enableAcceleratedNetworking=tobool(properties.enableAcceleratedNetworking), "
                "diskState=tostring(properties.diskState), "
                "timeCreated=tostring(properties.timeCreated), "
                "vmSize=tostring(properties.hardwareProfile.vmSize), "
                "vmLicenseType=tostring(properties.licenseType), "
                "vmOsType=tostring(properties.storageProfile.osDisk.osType), "
                "vmPowerState=tostring(properties.extended.instanceView.powerState.code), "
                "aspNumberOfSites=toint(properties.numberOfSites) | order by id asc"
            )
            defender_pricings_query = (
                f"SecurityResources | where subscriptionId =~ '{sub_id}' and type =~ 'microsoft.security/pricings' "
                "| project id, name, pricingTier=tostring(properties.pricingTier) | order by name asc"
            )
            rbac_sprawl_query = (
                f"AuthorizationResources | where subscriptionId =~ '{sub_id}' "
                "and type =~ 'microsoft.authorization/roleassignments' "
                "and tolower(tostring(properties.scope)) == tolower(strcat('/subscriptions/', subscriptionId)) "
                "| extend roleDefId=tolower(tostring(properties.roleDefinitionId)) "
                "| where roleDefId endswith '/8e3af657-a8ff-443c-a75c-2fe8c4bcb635' "
                "or roleDefId endswith '/b24988ac-6180-42a0-ab88-20f7382dd24c' "
                "or roleDefId endswith '/18d7d88d-d35e-4fb5-a5c3-7773c20a72d9' "
                "| summarize count=count() by roleDefId"
            )
            advisor_query = (
                f"AdvisorResources | where {where_clause} and type =~ 'microsoft.advisor/recommendations' "
                "and (isempty(tostring(properties.recommendationStatus)) or tostring(properties.recommendationStatus) in~ ('New','InProgress','Active')) "
                "| project id, name, resourceGroup, "
                "category=tostring(properties.category), "
                "impact=tostring(properties.impact), "
                "recommendationStatus=tostring(properties.recommendationStatus), "
                "targetResourceId=tostring(properties.resourceMetadata.resourceId), "
                "impactedField=tostring(properties.impactedField), "
                "impactedValue=tostring(properties.impactedValue), "
                "problem=tostring(properties.shortDescription.problem), "
                "solution=tostring(properties.shortDescription.solution), "
                "annualSavingsAmount=todouble(properties.extendedProperties.annualSavingsAmount), "
                "savingsCurrency=tostring(properties.extendedProperties.savingsCurrency) "
                "| order by id asc"
            )
            defender_query = (
                f"SecurityResources | where {where_clause} and type =~ 'microsoft.security/assessments' "
                "| project id, name, resourceGroup, "
                "displayName=tostring(properties.displayName), "
                "statusCode=tostring(properties.status.code), "
                "severity=tostring(properties.metadata.severity), "
                "resourceId=coalesce(tostring(properties.resourceDetails.Id), tostring(properties.resourceDetails.id), tostring(properties.resourceDetails.AzureResourceId)) "
                "| order by id asc"
            )
            cfg_rows, _, cfg_err = run_arg_paginated(runner, sub_id, cfg_query)
            ext_rows, _, ext_err = run_arg_paginated(runner, sub_id, waf_compute_query)
            pricing_rows, _, pricing_err = run_arg_paginated(runner, sub_id, defender_pricings_query)
            rbac_rows, _, rbac_err = run_arg_paginated(runner, sub_id, rbac_sprawl_query)
            adv_rows, _, adv_err = run_arg_paginated(runner, sub_id, advisor_query)
            def_rows, _, def_err = run_arg_paginated(runner, sub_id, defender_query)

            # Optional scoped read-only ARM probes (not listed in ARG supported-types catalog)
            lock_items: list[dict[str, Any]] = []
            lock_err: str | None = None
            l_code, l_out, l_stderr = runner(
                [
                    "az",
                    "lock",
                    "list",
                    "--subscription",
                    sub_id,
                    "--query",
                    "[].{id:id,name:name,level:level,resourceGroup:resourceGroup}",
                    "--only-show-errors",
                    "-o",
                    "json",
                ]
            )
            if l_code == 0:
                try:
                    parsed_locks = json.loads(l_out)
                    if isinstance(parsed_locks, list):
                        lock_items = parsed_locks
                    else:
                        lock_err = "malformed_locks_json"
                except json.JSONDecodeError:
                    lock_err = "malformed_locks_json"
            else:
                lock_err = classify_cli_error(l_stderr)

            budget_items: list[dict[str, Any]] = []
            budget_err: str | None = None
            b_code, b_out, b_stderr = runner(
                [
                    "az",
                    "consumption",
                    "budget",
                    "list",
                    "--subscription",
                    sub_id,
                    "--query",
                    "[].{id:id,name:name,amount:amount,timeGrain:timeGrain}",
                    "--only-show-errors",
                    "-o",
                    "json",
                ]
            )
            if b_code == 0:
                try:
                    parsed_budgets = json.loads(b_out)
                    if isinstance(parsed_budgets, list):
                        budget_items = parsed_budgets
                    else:
                        budget_err = "malformed_budgets_json"
                except json.JSONDecodeError:
                    budget_err = "malformed_budgets_json"
            else:
                budget_err = classify_cli_error(b_stderr)

            combined_cfg_err = cfg_err or adv_err or def_err
            scope_config.append({"scope": raw_scope, "count": len(cfg_rows), "items": cfg_rows, "error": cfg_err})
            scope_extended.append(
                {
                    "scope": raw_scope,
                    "subscription_id": sub_id,
                    "resource_group": rg_name,
                    "waf_compute_items": ext_rows,
                    "waf_compute_error": ext_err,
                    "defender_pricings": pricing_rows,
                    "defender_pricings_error": pricing_err,
                    "rbac_privileged_counts": rbac_rows,
                    "rbac_error": rbac_err,
                    "locks": lock_items,
                    "locks_error": lock_err,
                    "budgets": budget_items,
                    "budgets_error": budget_err,
                }
            )
            scope_advisor.append({"scope": raw_scope, "count": len(adv_rows), "items": adv_rows, "error": adv_err})
            scope_defender.append({"scope": raw_scope, "count": len(def_rows), "items": def_rows, "error": def_err})
            scope_checks.append(
                {
                    "category": "configuration",
                    "scope": raw_scope,
                    "status": "observed" if inv_complete and combined_cfg_err is None else "unknown",
                    "evidence": (
                        f"Collected allowlisted scalar configuration for {len(cfg_rows)} resources, "
                        f"{len(adv_rows)} Advisor recommendations, and {len(def_rows)} Defender assessments in _meta/controls-evidence.json."
                        if inv_complete and combined_cfg_err is None
                        else f"Configuration/Advisor/Defender projection incomplete: {combined_cfg_err or 'inventory incomplete'}."
                    ),
                }
            )

        if "operations" in categories:
            ops_query = (
                f"Resources | where {where_clause} and type in~ ("
                "'microsoft.operationalinsights/workspaces','microsoft.insights/components',"
                "'microsoft.insights/actiongroups','microsoft.insights/metricalerts',"
                "'microsoft.insights/activitylogalerts','microsoft.insights/autoscalesettings',"
                "'microsoft.insights/datacollectionrules') "
                "| project id, name, type, resourceGroup, location, "
                "retentionInDays=toint(properties.retentionInDays), "
                "dailyQuotaGb=todouble(properties.workspaceCapping.dailyQuotaGb), "
                "workspaceResourceId=tostring(properties.WorkspaceResourceId), "
                "enabled=tobool(properties.enabled), "
                "emailCount=array_length(properties.emailReceivers), "
                "armRoleCount=array_length(properties.armRoleReceivers), "
                "totalReceivers=(coalesce(array_length(properties.emailReceivers),0)"
                "+coalesce(array_length(properties.smsReceivers),0)"
                "+coalesce(array_length(properties.webhookReceivers),0)"
                "+coalesce(array_length(properties.azureAppPushReceivers),0)"
                "+coalesce(array_length(properties.itsmReceivers),0)"
                "+coalesce(array_length(properties.azureFunctionReceivers),0)"
                "+coalesce(array_length(properties.logicAppReceivers),0)"
                "+coalesce(array_length(properties.armRoleReceivers),0)"
                "+coalesce(array_length(properties.eventHubReceivers),0)), "
                "alertConditions=tostring(properties.condition.allOf), "
                "autoscaleTargetId=tostring(properties.targetResourceUri) | order by id asc"
            )
            ops_rows, _, ops_err = run_arg_paginated(runner, sub_id, ops_query)
            diag_samples: list[dict[str, Any]] = []
            eligible_diag_targets = [
                row["id"]
                for row in inv_rows
                if str(row.get("type", "")).lower() in DIAG_TARGET_TYPES and row.get("rg_role") != "excluded"
            ]
            diag_targets = eligible_diag_targets[:max_diag_targets]
            diag_truncated = len(diag_targets) < len(eligible_diag_targets)
            diag_err: str | None = None
            diag_jmes = (
                "not_null(value, @)[].{name:name,workspaceId:workspaceId,storageAccountId:storageAccountId,"
                "eventHubRuleConfigured:eventHubAuthorizationRuleId != null,"
                "logs:logs[].{enabled:enabled},metrics:metrics[].{enabled:enabled}}"
            )
            for res_id in diag_targets:
                d_code, d_out, d_stderr = runner(
                    [
                        "az",
                        "monitor",
                        "diagnostic-settings",
                        "list",
                        "--resource",
                        res_id,
                        "--query",
                        diag_jmes,
                        "--only-show-errors",
                        "-o",
                        "json",
                    ]
                )
                if d_code != 0:
                    diag_err = redact_error_text(d_stderr)
                    continue
                parsed_diag, p_err = parse_diag_settings(d_out)
                if p_err:
                    diag_err = p_err
                else:
                    diag_samples.append({"resource_id": res_id, "settings": parsed_diag})
            scope_ops.append(
                {
                    "scope": raw_scope,
                    "monitoring_resources": ops_rows,
                    "eligible_diag_target_count": len(eligible_diag_targets),
                    "sampled_diag_target_count": len(diag_targets),
                    "diagnostic_settings": diag_samples,
                    "error": ops_err or diag_err or ("diag_target_cap_exceeded" if diag_truncated else None),
                }
            )
            scope_checks.append(
                {
                    "category": "operations",
                    "scope": raw_scope,
                    "status": (
                        "observed"
                        if inv_complete and ops_err is None and diag_err is None and not diag_truncated
                        else "unknown"
                    ),
                    "evidence": (
                        f"Observed {len(ops_rows)} monitoring resources and {len(diag_samples)}/{len(eligible_diag_targets)} diagnostic-setting targets; runtime ingestion/delivery not tested."
                        if inv_complete and ops_err is None and diag_err is None and not diag_truncated
                        else (
                            f"Operations diagnostic sampling capped at {len(diag_targets)}/{len(eligible_diag_targets)} targets (increase --max-diag-targets)."
                            if inv_complete and ops_err is None and diag_err is None
                            else f"Operations collection partial: {ops_err or diag_err or 'inventory incomplete'}."
                        )
                    ),
                }
            )

        if "recovery" in categories:
            rec_query = (
                f"Resources | where {where_clause} and type in~ ("
                "'microsoft.recoveryservices/vaults','microsoft.dataprotection/backupvaults',"
                "'microsoft.sql/managedinstances','microsoft.sql/servers/databases') "
                "| project id, name, type, resourceGroup, location, "
                "zoneRedundant=tobool(properties.zoneRedundant), "
                "storageAccountType=tostring(properties.storageAccountType), "
                "currentBackupStorageRedundancy=tostring(properties.currentBackupStorageRedundancy), "
                "requestedBackupStorageRedundancy=tostring(properties.requestedBackupStorageRedundancy), "
                "rsvSoftDelete=tostring(properties.securitySettings.softDeleteSettings.softDeleteState), "
                "rsvImmutability=tostring(properties.securitySettings.immutabilitySettings.state) "
                "| order by id asc"
            )
            if rg_name:
                safe_rg = rg_name.replace("'", "''")
                bkp_where = (
                    f"subscriptionId =~ '{sub_id}' and (resourceGroup =~ '{safe_rg}' or "
                    f"tolower(coalesce(tostring(properties.sourceResourceId), tostring(properties.dataSourceInfo.resourceID))) contains '/resourcegroups/{safe_rg.lower()}/')"
                )
            else:
                bkp_where = where_clause
            bkp_items_query = (
                f"RecoveryServicesResources | where {bkp_where} and "
                "type in~ ('microsoft.recoveryservices/vaults/backupfabrics/protectioncontainers/protecteditems',"
                "'microsoft.dataprotection/backupvaults/backupinstances') "
                "| project id, name, type, resourceGroup, "
                "protectionState=coalesce(tostring(properties.protectionState), tostring(properties.currentProtectionState)), "
                "protectionStatus=tostring(properties.protectionStatus), "
                "lastBackupStatus=tostring(properties.lastBackupStatus), "
                "lastBackupTime=tostring(properties.lastBackupTime), "
                "sourceResourceId=coalesce(tostring(properties.sourceResourceId), tostring(properties.dataSourceInfo.resourceID)) "
                "| order by id asc"
            )
            rec_rows, _, rec_err = run_arg_paginated(runner, sub_id, rec_query)
            bkp_rows, _, bkp_err = run_arg_paginated(runner, sub_id, bkp_items_query)
            combined_rec_err = rec_err or bkp_err
            scope_rec.append(
                {
                    "scope": raw_scope,
                    "items": rec_rows,
                    "protected_items": bkp_rows,
                    "protected_items_error": bkp_err,
                    "error": combined_rec_err,
                }
            )
            scope_checks.append(
                {
                    "category": "recovery",
                    "scope": raw_scope,
                    "status": "observed" if inv_complete and combined_rec_err is None else "unknown",
                    "evidence": (
                        f"Observed {len(rec_rows)} vault/database redundancy records and {len(bkp_rows)} backup protected-item/instance records; live restore/cutover drills remain unverified unless separately evidenced."
                        if inv_complete and combined_rec_err is None
                        else f"Recovery projection incomplete: {combined_rec_err or 'inventory incomplete'}."
                    ),
                }
            )

        if "utilization" in categories:
            eligible_metric_targets = [
                (row["id"], str(row.get("type", "")).lower())
                for row in inv_rows
                if str(row.get("type", "")).lower() in METRIC_SPECS and row.get("rg_role") != "excluded"
            ]
            metric_targets = eligible_metric_targets[:max_metric_targets]
            metric_truncated = len(metric_targets) < len(eligible_metric_targets)
            metric_items: list[dict[str, Any]] = []
            metric_errors: list[str] = []
            incomplete_metric_targets = 0
            for res_id, rtype in metric_targets:
                metric_csv, expected_metric_count, metric_aggs = METRIC_SPECS[rtype]
                m_code, m_out, m_stderr = runner(
                    [
                        "az",
                        "monitor",
                        "metrics",
                        "list",
                        "--subscription",
                        sub_id,
                        "--resource",
                        res_id,
                        "--metric",
                        metric_csv,
                        "--start-time",
                        metrics_start,
                        "--end-time",
                        metrics_end,
                        "--interval",
                        "PT1H",
                        "--aggregation",
                        *metric_aggs,
                        "--only-show-errors",
                        "-o",
                        "json",
                    ]
                )
                if m_code != 0:
                    err_cls = classify_cli_error(m_stderr)
                    metric_errors.append(err_cls)
                    metric_items.append({"resource_id": res_id, "type": rtype, "status": "error", "error": err_cls})
                    continue
                summaries, m_err = parse_metric_summaries(m_out)
                if m_err or summaries is None:
                    metric_errors.append(m_err or "malformed_metrics_json")
                    metric_items.append(
                        {
                            "resource_id": res_id,
                            "type": rtype,
                            "status": "error",
                            "error": m_err or "malformed_metrics_json",
                        }
                    )
                else:
                    all_observed = len(summaries) >= expected_metric_count and all(
                        s.get("status") == "observed" for s in summaries
                    )
                    if not all_observed:
                        incomplete_metric_targets += 1
                    metric_items.append(
                        {
                            "resource_id": res_id,
                            "type": rtype,
                            "status": "ok" if all_observed else "partial_or_empty",
                            "metrics": summaries,
                        }
                    )
            scope_metrics.append(
                {
                    "scope": raw_scope,
                    "window": {"start": metrics_start, "end": metrics_end, "interval": "PT1H"},
                    "eligible_target_count": len(eligible_metric_targets),
                    "target_count": len(metric_targets),
                    "incomplete_target_count": incomplete_metric_targets,
                    "items": metric_items,
                    "errors": sorted(set(metric_errors + (["metric_target_cap_exceeded"] if metric_truncated else []))),
                }
            )
            if not inv_complete:
                scope_checks.append(
                    {
                        "category": "utilization",
                        "scope": raw_scope,
                        "status": "unknown",
                        "evidence": "Inventory incomplete; utilization metric targets could not be reconciled.",
                    }
                )
            elif metric_errors:
                scope_checks.append(
                    {
                        "category": "utilization",
                        "scope": raw_scope,
                        "status": "unknown",
                        "evidence": f"Monitor metric collection encountered {', '.join(sorted(set(metric_errors)))} across {len(metric_targets)} targets in _meta/metrics-evidence.json.",
                    }
                )
            elif metric_truncated:
                scope_checks.append(
                    {
                        "category": "utilization",
                        "scope": raw_scope,
                        "status": "unknown",
                        "evidence": f"Monitor metric sampling capped at {len(metric_targets)}/{len(eligible_metric_targets)} targets (increase --max-metric-targets).",
                    }
                )
            elif incomplete_metric_targets > 0:
                scope_checks.append(
                    {
                        "category": "utilization",
                        "scope": raw_scope,
                        "status": "unknown",
                        "evidence": (
                            f"Monitor metric responses had empty or missing samples on {incomplete_metric_targets}/{len(metric_targets)} targets; "
                            "observed summaries are retained in _meta/metrics-evidence.json."
                        ),
                    }
                )
            else:
                scope_checks.append(
                    {
                        "category": "utilization",
                        "scope": raw_scope,
                        "status": "observed",
                        "evidence": (
                            f"Collected 7-day PT1H Azure Monitor metric summaries for {len(metric_targets)} compute/database targets in _meta/metrics-evidence.json."
                            if metric_targets
                            else "No compute/database metric targets present in scope; 0 metric series required in _meta/metrics-evidence.json."
                        ),
                    }
                )

        if "policy" in categories:
            pol_scope_args = (
                ["--resource-group", rg_name, "--subscription", sub_id]
                if rg_name
                else ["--subscription", sub_id, "--disable-scope-strict-match", "true"]
            )
            p_code, p_out, p_err = runner(
                [
                    "az",
                    "policy",
                    "assignment",
                    "list",
                    *pol_scope_args,
                    "--query",
                    "[].{id:id,name:name,displayName:displayName,scope:scope,enforcementMode:enforcementMode,policyDefinitionId:policyDefinitionId}",
                    "--only-show-errors",
                    "-o",
                    "json",
                ]
            )
            if p_code == 0:
                try:
                    pol_items = json.loads(p_out)
                except json.JSONDecodeError:
                    pol_items = None
                if isinstance(pol_items, list):
                    scope_policy.append({"scope": raw_scope, "count": len(pol_items), "assignments": pol_items})
                    scope_checks.append(
                        {
                            "category": "policy",
                            "scope": raw_scope,
                            "status": "observed",
                            "evidence": f"Listed {len(pol_items)} policy assignment headers in _meta/scoped-policy-observations.json (enforcement modes only; effective compliance state not inferred).",
                        }
                    )
                else:
                    scope_checks.append(
                        {
                            "category": "policy",
                            "scope": raw_scope,
                            "status": "unknown",
                            "evidence": "Policy assignment output was not a JSON list.",
                        }
                    )
            else:
                scope_checks.append(
                    {
                        "category": "policy",
                        "scope": raw_scope,
                        "status": "unknown",
                        "evidence": f"Policy assignment probe failed ({redact_error_text(p_err)}).",
                    }
                )

        if "billing" in categories:
            cost_contract = project_root / "contracts/03-cost-management.json"
            billing_status = "unknown"
            billing_note = "Pending Cost Management collection in contracts/03-cost-management.json."
            if cost_contract.is_file() and not cost_contract.is_symlink():
                try:
                    cost_doc = json.loads(cost_contract.read_text(encoding="utf-8"))
                    matching = [
                        item
                        for item in cost_doc.get("evidence", [])
                        if str(item.get("request", {}).get("scope", "")).lower() == raw_scope.lower()
                    ]
                    if matching and all(item.get("status") == "complete" for item in matching):
                        billing_status = "observed"
                        billing_note = (
                            "Verified complete Cost Management evidence in contracts/03-cost-management.json."
                        )
                except json.JSONDecodeError:
                    pass
            scope_checks.append(
                {
                    "category": "billing",
                    "scope": raw_scope,
                    "status": billing_status,
                    "evidence": billing_note,
                }
            )

        return {
            "checks": scope_checks,
            "inventories": scope_inventories,
            "topology": scope_topology,
            "config": scope_config,
            "extended": scope_extended,
            "advisor": scope_advisor,
            "defender": scope_defender,
            "ops": scope_ops,
            "recovery": scope_rec,
            "metrics": scope_metrics,
            "policy": scope_policy,
            "discovered": scope_discovered,
        }

    if azure_scopes:
        workers = min(4, len(azure_scopes))
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            scope_results = list(pool.map(collect_single_scope, azure_scopes))
        for res in scope_results:
            checks.extend(res["checks"])
            inventories.extend(res["inventories"])
            topology_obs.extend(res["topology"])
            config_obs.extend(res["config"])
            extended_obs.extend(res["extended"])
            advisor_obs.extend(res["advisor"])
            defender_obs.extend(res["defender"])
            operations_obs.extend(res["ops"])
            recovery_obs.extend(res["recovery"])
            metrics_obs.extend(res["metrics"])
            policy_obs.extend(res["policy"])
            discovered_items.extend(res["discovered"])

    if not checks:
        coverage = "not_assessed"
    elif any(item["status"] in ("unknown", "denied") for item in checks):
        coverage = (
            "partial"
            if any(item["status"] in ("observed", "declared", "inferred") for item in checks)
            else "not_assessed"
        )
    else:
        coverage = "complete"

    inv_payload = {"collected_at": timestamp, "inventories": inventories}
    inv_bytes = write_json_atomic(safe_project_file(project_root, "_meta/live-inventory.json"), inv_payload)
    inv_sha = sha256_bytes(inv_bytes)

    reg_resources: list[dict[str, Any]] = []
    for inv_idx, inv in enumerate(inventories):
        for res_idx, res in enumerate(inv.get("resources", [])):
            if res.get("id") and res.get("name") and res.get("type"):
                reg_resources.append(
                    {
                        "id": res["id"],
                        "name": res["name"],
                        "type": str(res["type"]).lower(),
                        "count": 1,
                        "evidence_id": "inventory",
                        "locator": f"/inventories/{inv_idx}/resources/{res_idx}",
                        "source_locator": f"/inventories/{inv_idx}/resources/{res_idx}",
                    }
                )
    write_json_atomic(
        safe_project_file(project_root, "_meta/register-inventory.json"),
        {"collected_at": timestamp, "source_sha256": inv_sha, "resources": reg_resources},
    )
    write_json_atomic(
        safe_project_file(project_root, "_meta/controls-evidence.json"),
        {
            "collected_at": timestamp,
            "topology": topology_obs,
            "configuration": config_obs,
            "extended": extended_obs,
            "advisor": advisor_obs,
            "defender": defender_obs,
            "policy": policy_obs,
        },
    )
    if "configuration" in categories:
        write_json_atomic(
            safe_project_file(project_root, "_meta/advisor-defender-evidence.json"),
            {"collected_at": timestamp, "advisor": advisor_obs, "defender": defender_obs},
        )
    if static_iac_summary is not None:
        write_json_atomic(safe_project_file(project_root, "_meta/static-iac-evidence.json"), static_iac_summary)
    if "topology" in categories:
        write_json_atomic(
            safe_project_file(project_root, "_meta/scalar-topology.json"),
            {"collected_at": timestamp, "topology": topology_obs},
        )
    if "policy" in categories:
        write_json_atomic(
            safe_project_file(project_root, "_meta/scoped-policy-observations.json"),
            {"collected_at": timestamp, "policy": policy_obs},
        )
    if "utilization" in categories:
        write_json_atomic(
            safe_project_file(project_root, "_meta/metrics-evidence.json"),
            {"collected_at": timestamp, "utilization": metrics_obs},
        )
    write_json_atomic(
        safe_project_file(project_root, "_meta/diagnostics-recovery-evidence.json"),
        {"collected_at": timestamp, "operations": operations_obs, "recovery": recovery_obs},
    )
    write_json_atomic(
        safe_project_file(project_root, "_meta/01-discovered-evidence.json"),
        {
            "collected_at": timestamp,
            "items": discovered_items,
            "subscriptions": [
                {
                    "scope": inv["scope"],
                    "subscription_id": inv["subscription_id"],
                    "subscription_name": inv.get("subscription_name"),
                    "resource_group": inv["resource_group"],
                    "completeness": "complete" if inv.get("complete") else "partial",
                    "count": inv.get("count", 0),
                    "note": inv.get("note") or inv.get("error", ""),
                }
                for inv in inventories
            ],
        },
    )
    quick_wins_doc = derive_quick_wins(
        collected_at=timestamp,
        inventories=inventories,
        topology_obs=topology_obs,
        config_obs=config_obs,
        extended_obs=extended_obs,
        advisor_obs=advisor_obs,
        defender_obs=defender_obs,
        operations_obs=operations_obs,
        recovery_obs=recovery_obs,
        metrics_obs=metrics_obs,
        static_iac_summary=static_iac_summary,
        scope_request=scope_request,
    )
    write_json_atomic(safe_project_file(project_root, "_meta/quick-wins.json"), quick_wins_doc)
    evidence_contract = {"coverage": coverage, "checks": checks}
    write_json_atomic(safe_project_file(project_root, "contracts/assessment-evidence.json"), evidence_contract)
    return evidence_contract


SENSITIVE_NSG_PORTS = (22, 3389, 1433, 3306, 5432, 6379, 27017, 9200)
PUBLIC_SOURCES = {"*", "internet", "0.0.0.0/0", "any", "::/0"}
EXEMPT_NSG_SUBNETS = {"gatewaysubnet", "azurefirewallsubnet", "azurebastionsubnet", "routeserversubnet", "azurefirewallmanagementsubnet"}
OUTDATED_TLS_VALUES = {"1.0", "1.1", "tls1_0", "tls1_1", "tlsv1_0", "tlsv1_1", "tls10", "tls11"}
EOL_APP_RUNTIMES = ("node|14", "node|16", "node|18", "python|3.7", "python|3.8", "python|3.9", "dotnetcore|3", "dotnetcore|5", "dotnetcore|6", "dotnetcore|7", "php|7.")
LEGACY_VM_PREFIXES = ("standard_a", "standard_d1_v2", "standard_d2_v2", "standard_d3_v2", "standard_d4_v2", "standard_ds1_v2", "standard_ds2_v2", "standard_ds3_v2", "standard_ds4_v2")
DIAG_CRITICAL_TYPES = {
    "microsoft.keyvault/vaults",
    "microsoft.network/azurefirewalls",
    "microsoft.network/applicationgateways",
    "microsoft.sql/managedinstances",
    "microsoft.sql/servers",
    "microsoft.storage/storageaccounts",
    "microsoft.containerservice/managedclusters",
    "microsoft.web/sites",
}
STATEFUL_LOCK_TYPES = {
    "microsoft.keyvault/vaults",
    "microsoft.sql/servers",
    "microsoft.sql/managedinstances",
    "microsoft.documentdb/databaseaccounts",
    "microsoft.dbforpostgresql/flexibleservers",
    "microsoft.storage/storageaccounts",
    "microsoft.recoveryservices/vaults",
}
MIN_METRIC_SAMPLES_7D = 118  # >= 70% of 168 hourly samples in a 7-day window


def _is_outdated_tls(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    norm = value.strip().lower().replace("-", "_")
    return norm in OUTDATED_TLS_VALUES


def _parse_port_specs(single: Any, multi: Any) -> list[str]:
    specs: list[str] = []
    if isinstance(single, str) and single.strip():
        specs.append(single.strip())
    if isinstance(multi, list):
        specs.extend(str(p).strip() for p in multi if str(p).strip())
    elif isinstance(multi, str) and multi.strip():
        raw = multi.strip()
        if raw.startswith("["):
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, list):
                    specs.extend(str(p).strip() for p in parsed if str(p).strip())
            except json.JSONDecodeError:
                specs.append(raw)
        else:
            specs.append(raw)
    return specs


def _spec_covers_port(spec: str, port: int) -> bool:
    if spec == "*":
        return True
    if "-" in spec:
        parts = spec.split("-", 1)
        try:
            lo, hi = int(parts[0]), int(parts[1])
            return lo <= port <= hi
        except ValueError:
            return False
    try:
        return int(spec) == port
    except ValueError:
        return False


def _rule_has_public_source(rule: dict[str, Any]) -> bool:
    for spec in _parse_port_specs(rule.get("sourcePrefix"), rule.get("sourcePrefixes")):
        if spec.lower() in PUBLIC_SOURCES:
            return True
    return False


def _nsg_exposed_ports(rules: list[dict[str, Any]]) -> list[int]:
    """Evaluate inbound NSG rules in priority order; higher-priority Deny blocks lower-priority Allow."""
    inbound = sorted(
        (r for r in rules if str(r.get("direction") or "").lower() == "inbound"),
        key=lambda r: int(r.get("priority") or 65535),
    )
    exposed: list[int] = []
    for port in SENSITIVE_NSG_PORTS:
        for rule in inbound:
            if not _rule_has_public_source(rule):
                continue
            ports = _parse_port_specs(rule.get("destPort"), rule.get("destPorts"))
            if not any(_spec_covers_port(spec, port) for spec in ports):
                continue
            access = str(rule.get("access") or "").lower()
            if access == "deny":
                break
            if access == "allow":
                exposed.append(port)
                break
    return exposed


def _is_covered_by_lock(res_id: str, locks: list[dict[str, Any]]) -> bool:
    """Return True if resource, its RG, or its subscription has a CanNotDelete/ReadOnly lock."""
    low_id = res_id.lower()
    parts = low_id.split("/")
    sub_prefix = f"/subscriptions/{parts[2]}" if len(parts) > 2 and parts[1] == "subscriptions" else ""
    rg_prefix = f"{sub_prefix}/resourcegroups/{parts[4]}" if len(parts) > 4 and parts[3] == "resourcegroups" else ""
    for lock in locks:
        level = str(lock.get("level") or "").lower()
        if level not in ("cannotdelete", "readonly"):
            continue
        lid = str(lock.get("id") or "").lower()
        if "/providers/microsoft.authorization/locks/" in lid:
            lock_scope = lid.split("/providers/microsoft.authorization/locks/", 1)[0]
            if lock_scope in (sub_prefix, rg_prefix, low_id) or low_id.startswith(lock_scope + "/"):
                return True
    return False


def _qw_rule(
    rule_id: str,
    pillar: str,
    waf_check_id: str,
    title: str,
    *,
    status: str,
    impact: str,
    effort: str,
    rollout_risk: str,
    evaluated_count: int,
    affected_ids: list[str],
    provenance: str,
    remediation_hint: str,
    incomplete_reason: str | None = None,
    advisory_savings: list[dict[str, Any]] | None = None,
    context_reason: str | None = None,
    context_excluded_count: int | None = None,
) -> dict[str, Any]:
    deduped = list(dict.fromkeys(affected_ids))
    # Missing evidence cannot show that a rule does not apply.
    if status == "not_applicable" and incomplete_reason:
        status = "unknown"
    entry: dict[str, Any] = {
        "rule_id": rule_id,
        "pillar": pillar,
        "waf_check_id": waf_check_id,
        "title": title,
        "status": status,
        "impact": impact,
        "effort": effort,
        "rollout_risk": rollout_risk,
        "evaluated_count": evaluated_count,
        "affected_count": len(deduped),
        "sample_resource_ids": deduped[:10],
        "provenance": provenance,
        "remediation_hint": remediation_hint,
    }
    if incomplete_reason:
        entry["incomplete_reason"] = incomplete_reason
    if advisory_savings:
        entry["advisory_savings"] = advisory_savings
    if context_reason:
        entry["context_reason"] = context_reason
    if context_excluded_count is not None and context_excluded_count > 0:
        entry["context_excluded_count"] = context_excluded_count
    return entry


_ADVISOR_COMMITMENT_RE = re.compile(
    r"\b(?:reserv(?:ed|ation)s?|savings?\s+plan|ri\s+purchase|commitment)\b", re.IGNORECASE
)
_ADVISOR_TERM_3Y_RE = re.compile(r"(?:\bP3Y\b|\b3[\s-]*y(?:ea)?rs?\b|\b36[\s-]*months?\b)", re.IGNORECASE)
_ADVISOR_TERM_1Y_RE = re.compile(r"(?:\bP1Y\b|\b1[\s-]*y(?:ea)?r\b|\b12[\s-]*months?\b)", re.IGNORECASE)


def _advisor_item_text(item: dict[str, Any]) -> str:
    fields = (
        item.get("problem"),
        item.get("solution"),
        item.get("shortDescription"),
        item.get("recommendationTypeId"),
        item.get("term"),
    )
    return " ".join(str(v) for v in fields if v)


def _is_commitment_advisor_item(item: dict[str, Any]) -> bool:
    return bool(_ADVISOR_COMMITMENT_RE.search(_advisor_item_text(item)))


def _commitment_term_months(item: dict[str, Any]) -> int:
    text = _advisor_item_text(item)
    if _ADVISOR_TERM_3Y_RE.search(text) and not _ADVISOR_TERM_1Y_RE.search(text):
        return 36
    return 12


def _should_exclude_commitment_item(item: dict[str, Any], wctx: dict[str, Any]) -> bool:
    if not _is_commitment_advisor_item(item):
        return False
    if wctx["is_lab_or_sandbox"] or wctx["lifecycle"] in {"ephemeral", "decommissioning"}:
        return True
    months = wctx["lifespan_months"]
    if isinstance(months, int) and not isinstance(months, bool):
        return months < _commitment_term_months(item)
    return False


def _parse_workload_context(scope_request: dict[str, Any]) -> dict[str, Any]:
    raw = scope_request.get("workload_context")
    ctx = raw if isinstance(raw, dict) else {}
    env_tier = str(ctx.get("environment_tier") or "unknown").lower()
    lifecycle = str(ctx.get("lifecycle") or "unknown").lower()
    lifespan_months = ctx.get("expected_lifespan_months")
    criticality = str(ctx.get("criticality") or "unknown").lower()
    data_sensitivity = str(ctx.get("data_sensitivity") or "unknown").lower()
    is_lab_or_sandbox = env_tier in {"lab_poc", "sandbox"}
    is_low_risk_non_prod = (
        env_tier in {"lab_poc", "sandbox", "dev_test"}
        and data_sensitivity not in {"confidential", "regulated"}
        and criticality not in {"mission_critical", "business_critical"}
    )
    return {
        "raw": ctx,
        "env_tier": env_tier,
        "lifecycle": lifecycle,
        "lifespan_months": lifespan_months,
        "criticality": criticality,
        "data_sensitivity": data_sensitivity,
        "is_lab_or_sandbox": is_lab_or_sandbox,
        "is_low_risk_non_prod": is_low_risk_non_prod,
    }


def derive_quick_wins(
    *,
    collected_at: str,
    inventories: list[dict[str, Any]],
    topology_obs: list[dict[str, Any]],
    config_obs: list[dict[str, Any]],
    extended_obs: list[dict[str, Any]],
    advisor_obs: list[dict[str, Any]],
    defender_obs: list[dict[str, Any]],
    operations_obs: list[dict[str, Any]],
    recovery_obs: list[dict[str, Any]],
    metrics_obs: list[dict[str, Any]],
    static_iac_summary: dict[str, Any] | None,
    scope_request: dict[str, Any],
) -> dict[str, Any]:
    """Derive deterministic, epistemically honest 5-pillar WAF quick wins from collected evidence."""
    rules: list[dict[str, Any]] = []
    all_inv = [r for inv in inventories for r in inv.get("resources", []) if r.get("rg_role") != "excluded"]
    inv_complete = bool(inventories) and all(inv.get("complete") for inv in inventories)
    cfg_items = [r for c in config_obs for r in c.get("items", [])]
    cfg_complete = bool(config_obs) and all(c.get("error") is None for c in config_obs)
    ext_items = [r for e in extended_obs for r in e.get("waf_compute_items", [])]
    ext_complete = bool(extended_obs) and all(e.get("waf_compute_error") is None for e in extended_obs)
    topo_complete = bool(topology_obs) and all(t.get("error") is None for t in topology_obs)
    ops_items = [r for o in operations_obs for r in o.get("monitoring_resources", [])]
    ops_complete = bool(operations_obs) and all(o.get("error") is None for o in operations_obs)
    rec_items = [r for rc in recovery_obs for r in rc.get("items", [])]
    bkp_items = [r for rc in recovery_obs for r in rc.get("protected_items", [])]
    rec_complete = bool(recovery_obs) and all(rc.get("error") is None for rc in recovery_obs)

    wctx = _parse_workload_context(scope_request)
    is_low_risk_non_prod = wctx["is_low_risk_non_prod"]
    is_lab_or_sandbox = wctx["is_lab_or_sandbox"]

    # ── 1. SECURITY (SE) ────────────────────────────────────────────────────
    waf_policies = [
        r for r in ext_items
        if str(r.get("type", "")).lower()
        in (
            "microsoft.network/applicationgatewaywebapplicationfirewallpolicies",
            "microsoft.network/frontdoorwebapplicationfirewallpolicies",
        )
    ]
    app_gws = [r for r in ext_items if str(r.get("type", "")).lower() == "microsoft.network/applicationgateways"]
    waf_detect_ids: list[str] = []
    for p in waf_policies:
        mode = str(p.get("wafPolicyMode") or "").lower()
        state = str(p.get("wafPolicyState") or "").lower()
        if mode == "detection" or state == "disabled":
            waf_detect_ids.append(p["id"])
    for gw in app_gws:
        if not gw.get("appGwFirewallPolicyId"):
            if gw.get("appGwWafEnabled") is False or str(gw.get("appGwWafMode") or "").lower() == "detection":
                waf_detect_ids.append(gw["id"])
    rules.append(
        _qw_rule(
            "SE-WAF-PREVENTION",
            "Security",
            "SE:06",
            "WAF operating in Detection or Disabled mode (move to Prevention after log tuning)",
            status="observed" if ext_complete else "unknown",
            impact="High",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(waf_policies) + len(app_gws),
            affected_ids=waf_detect_ids,
            provenance="_meta/controls-evidence.json#extended.waf_compute_items",
            remediation_hint="Review WAF false positives in logs, add exclusions, then set policySettings.mode='Prevention'.",
            incomplete_reason=None if ext_complete else "Extended WAF/compute ARG query incomplete or not collected.",
        )
    )

    public_http = [
        r for r in cfg_items
        if (
            (str(r.get("type", "")).lower() in ("microsoft.web/sites", "microsoft.apimanagement/service") and str(r.get("publicNetworkAccess") or "").lower() != "disabled")
            or (str(r.get("type", "")).lower() == "microsoft.app/containerapps" and r.get("acaExternalIngress") is True)
        )
    ]
    has_waf_in_scope = bool(waf_policies) or any(gw.get("appGwWafEnabled") is True or gw.get("appGwFirewallPolicyId") for gw in app_gws)
    rules.append(
        _qw_rule(
            "SE-WAF-MISSING",
            "Security",
            "SE:06",
            "Public HTTP endpoints with no observed WAF front-end in authorized scope",
            status=("observed" if (cfg_complete and ext_complete) else "unknown") if public_http else "not_applicable",
            impact="High",
            effort="1-2d",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(public_http),
            affected_ids=[r["id"] for r in public_http] if (public_http and not has_waf_in_scope) else [],
            provenance="_meta/controls-evidence.json#configuration+extended",
            remediation_hint="Place public web/API endpoints behind Azure Front Door or Application Gateway with Prevention-mode WAF (verify if edge WAF exists outside authorized scope).",
            incomplete_reason=None if (cfg_complete and ext_complete) else "Configuration or WAF evidence incomplete.",
        )
    )

    fw_policies = [r for r in ext_items if str(r.get("type", "")).lower() == "microsoft.network/firewallpolicies"]
    fw_idps_ids = [
        r["id"] for r in fw_policies
        if str(r.get("fwIdpsMode") or "").lower() in ("off", "alert", "")
        and "premium" in str(r.get("skuTier") or "").lower()
    ]
    rules.append(
        _qw_rule(
            "SE-FW-IDPS",
            "Security",
            "SE:06",
            "Azure Firewall Premium IDPS in Off/Alert mode instead of Deny",
            status=("observed" if ext_complete else "unknown") if fw_policies else "not_applicable",
            impact="High",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(fw_policies),
            affected_ids=fw_idps_ids,
            provenance="_meta/controls-evidence.json#extended.waf_compute_items",
            remediation_hint="Review IDPS Alert logs, tune bypass/signature rules, then switch intrusionDetection.mode to Deny.",
            incomplete_reason=None if ext_complete else "Firewall policy evidence incomplete.",
        )
    )

    # Outdated TLS (explicit < 1.2 only; never treat null siteConfig as outdated)
    tls_bad: list[str] = []
    for r in cfg_items:
        rt = str(r.get("type", "")).lower()
        if (
            (rt == "microsoft.web/sites" and _is_outdated_tls(r.get("minTlsVersion")))
            or (rt == "microsoft.storage/storageaccounts" and _is_outdated_tls(r.get("storageMinTls")))
            or (rt in ("microsoft.sql/servers", "microsoft.sql/managedinstances") and _is_outdated_tls(r.get("sqlMinTls")))
            or (rt == "microsoft.cache/redis" and _is_outdated_tls(r.get("redisMinTlsVersion")))
            or (rt == "microsoft.documentdb/databaseaccounts" and _is_outdated_tls(r.get("cosmosMinTls")))
            or (rt in ("microsoft.servicebus/namespaces", "microsoft.eventhub/namespaces") and _is_outdated_tls(r.get("sbMinTls")))
            or (rt == "microsoft.apimanagement/service" and (str(r.get("apimTls10") or "").lower() == "true" or str(r.get("apimTls11") or "").lower() == "true"))
        ):
            tls_bad.append(r["id"])
    for gw in app_gws:
        if _is_outdated_tls(gw.get("appGwMinTls")):
            tls_bad.append(gw["id"])
    rules.append(
        _qw_rule(
            "SE-TLS-OUTDATED",
            "Security",
            "SE:07",
            "Outdated TLS (< 1.2) explicitly configured on services or gateways",
            status="observed" if (cfg_complete and ext_complete) else "unknown",
            impact="High",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(cfg_items) + len(app_gws),
            affected_ids=tls_bad,
            provenance="_meta/controls-evidence.json#configuration+extended",
            remediation_hint="Verify legacy client compatibility, then enforce TLS 1.2 minimum across App Service, Storage, SQL, Redis, Cosmos, Service Bus, Event Hubs, App Gateway, and APIM.",
            incomplete_reason=None if (cfg_complete and ext_complete) else "Configuration evidence incomplete.",
        )
    )

    # Static credentials / local auth enabled
    local_auth_ids: list[str] = []
    for r in cfg_items:
        rt = str(r.get("type", "")).lower()
        if (
            (rt == "microsoft.storage/storageaccounts" and r.get("storageAllowSharedKey") is True)
            or (rt == "microsoft.containerregistry/registries" and r.get("acrAdminEnabled") is True)
            or (rt in ("microsoft.servicebus/namespaces", "microsoft.eventhub/namespaces", "microsoft.documentdb/databaseaccounts", "microsoft.cognitiveservices/accounts") and r.get("sbDisableLocalAuth") is False)
            or (rt == "microsoft.insights/components" and r.get("aiDisableLocalAuth") is False)
            or (rt == "microsoft.cache/redis" and r.get("redisDisableAccessKeyAuth") is False)
            or (rt == "microsoft.sql/servers" and r.get("entraOnlySql") is False)
            or (rt == "microsoft.dbforpostgresql/flexibleservers" and str(r.get("pgPasswordAuth") or "").lower() == "enabled")
            or (rt == "microsoft.containerservice/managedclusters" and r.get("aksDisableLocalAccounts") is False)
        ):
            local_auth_ids.append(r["id"])
    rules.append(
        _qw_rule(
            "SE-LOCAL-AUTH-ENABLED",
            "Security",
            "SE:05",
            "Static keys or local authentication enabled (migrate to Managed Identity + Entra RBAC)",
            status="observed" if cfg_complete else "unknown",
            impact="High",
            effort="1-2d",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(cfg_items),
            affected_ids=local_auth_ids,
            provenance="_meta/controls-evidence.json#configuration",
            remediation_hint="Assign Managed Identities and least-privilege Entra RBAC roles to callers first, validate auth logs, then disable shared keys/local auth.",
            incomplete_reason=None if cfg_complete else "Configuration evidence incomplete.",
        )
    )

    # Workloads without Managed Identity (verification signal, not proof of static creds)
    mi_types = {"microsoft.web/sites", "microsoft.app/containerapps", "microsoft.compute/virtualmachines", "microsoft.logic/workflows", "microsoft.datafactory/factories"}
    mi_targets = [r for r in cfg_items if str(r.get("type", "")).lower() in mi_types]
    no_mi_ids = [r["id"] for r in mi_targets if not str(r.get("identityType") or "").strip() or str(r.get("identityType")).lower() == "none"]
    rules.append(
        _qw_rule(
            "SE-MISSING-MANAGED-IDENTITY",
            "Security",
            "SE:05",
            "Compute/app workloads without Managed Identity enabled (verify credential model)",
            status=("observed" if cfg_complete else "unknown") if mi_targets else "not_applicable",
            impact="High",
            effort="1-4h",
            rollout_risk="Low-risk config",
            evaluated_count=len(mi_targets),
            affected_ids=no_mi_ids,
            provenance="_meta/controls-evidence.json#configuration",
            remediation_hint="Enable System-Assigned or User-Assigned Managed Identity on workloads and replace any app-setting secrets with Entra RBAC or Key Vault references.",
            incomplete_reason=None if cfg_complete else "Configuration evidence incomplete.",
        )
    )

    # Key Vault hardening (RBAC, purge protection, ACL defaultAction)
    kvs = [r for r in cfg_items if str(r.get("type", "")).lower() == "microsoft.keyvault/vaults"]
    kv_rbac_ids = [r["id"] for r in kvs if r.get("kvRbac") is False]
    kv_purge_ids = [r["id"] for r in kvs if r.get("kvPurgeProtection") is not True]
    kv_acl_ids = [r["id"] for r in kvs if str(r.get("kvNetworkDefaultAction") or "").lower() == "allow"]
    rules.append(
        _qw_rule(
            "SE-KV-RBAC-ACL",
            "Security",
            "SE:09",
            "Key Vaults using legacy Access Policies or open network ACL defaultAction=Allow",
            status=("observed" if cfg_complete else "unknown") if kvs else "not_applicable",
            impact="High",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(kvs),
            affected_ids=kv_rbac_ids + kv_acl_ids,
            provenance="_meta/controls-evidence.json#configuration",
            remediation_hint="Grant equivalent Key Vault RBAC roles before enabling enableRbacAuthorization=true, and restrict networkAcls.defaultAction to Deny with Private Endpoints.",
            incomplete_reason=None if cfg_complete else "Configuration evidence incomplete.",
        )
    )
    rules.append(
        _qw_rule(
            "SE-KV-PURGE-PROTECTION",
            "Security",
            "SE:09",
            "Key Vaults without Purge Protection enabled",
            status=("observed" if cfg_complete else "unknown") if kvs else "not_applicable",
            impact="High",
            effort="<1h",
            rollout_risk="Irreversible / Governance approval",
            evaluated_count=len(kvs),
            affected_ids=kv_purge_ids,
            provenance="_meta/controls-evidence.json#configuration",
            remediation_hint="Enable enablePurgeProtection=true after confirming retention governance (note: purge protection cannot be disabled once enabled).",
            incomplete_reason=None if cfg_complete else "Configuration evidence incomplete.",
        )
    )

    # Static IaC inline key access signal
    if static_iac_summary is not None:
        iac_sigs = static_iac_summary.get("signals", {})
        iac_bad = [static_iac_summary.get("signal_sources", {}).get("inline_key_access_pattern", "static-iac")] if iac_sigs.get("inline_key_access_pattern") else []
        rules.append(
            _qw_rule(
                "SE-IAC-INLINE-KEYS",
                "Security",
                "SE:09",
                "Static IaC references listKeys()/primary_access_key instead of Managed Identity or Key Vault references",
                status="observed",
                impact="High",
                effort="1-4h",
                rollout_risk="Requires client/traffic test",
                evaluated_count=len(static_iac_summary.get("bicep_files", [])) + len(static_iac_summary.get("terraform_files", [])),
                affected_ids=iac_bad,
                provenance="_meta/static-iac-evidence.json",
                remediation_hint="Replace listKeys()/primary_access_key outputs with RBAC role assignments or @Microsoft.KeyVault(...) references.",
            )
        )

    # App Service / Storage / Redis quick transport hardening
    transport_ids: list[str] = []
    for r in cfg_items:
        rt = str(r.get("type", "")).lower()
        if (
            (rt == "microsoft.web/sites" and (r.get("httpsOnly") is False or str(r.get("ftpsState") or "").lower() == "allallowed"))
            or (rt == "microsoft.storage/storageaccounts" and (r.get("storageHttpsOnly") is False or r.get("storageAllowBlobPublic") is True))
            or (rt == "microsoft.cache/redis" and r.get("redisEnableNonSslPort") is True)
        ):
            transport_ids.append(r["id"])
    rules.append(
        _qw_rule(
            "SE-TRANSPORT-HARDENING",
            "Security",
            "SE:07",
            "HTTPS-only disabled, FTP AllAllowed, public Blob access enabled, or Redis non-SSL port open",
            status="observed" if cfg_complete else "unknown",
            impact="High",
            effort="<1h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(cfg_items),
            affected_ids=transport_ids,
            provenance="_meta/controls-evidence.json#configuration",
            remediation_hint="Enforce httpsOnly=true, ftpsState=Disabled, supportsHttpsTrafficOnly=true, allowBlobPublicAccess=false, and Redis enableNonSslPort=false.",
            incomplete_reason=None if cfg_complete else "Configuration evidence incomplete.",
        )
    )

    # Open NSG management/data ports (priority-aware; labeled as configured allowance)
    nsg_rules_by_id: dict[str, list[dict[str, Any]]] = {}
    for t in topology_obs:
        for rule in t.get("nsg_rules", []):
            nid = str(rule.get("nsgId") or "")
            if nid:
                nsg_rules_by_id.setdefault(nid, []).append(rule)
    exposed_nsgs = [nid for nid, rlist in nsg_rules_by_id.items() if _nsg_exposed_ports(rlist)]
    rules.append(
        _qw_rule(
            "SE-NSG-OPEN-PORTS",
            "Security",
            "SE:06",
            "NSGs with inbound Allow rules from Internet/* to management or data ports (configured rule allowance)",
            status=("observed" if topo_complete else "unknown") if nsg_rules_by_id else ("not_applicable" if topo_complete else "unknown"),
            impact="High",
            effort="<1h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(nsg_rules_by_id),
            affected_ids=exposed_nsgs,
            provenance="_meta/scalar-topology.json#nsg_rules",
            remediation_hint="Restrict inbound SSH/RDP/DB rules to Azure Bastion, private CIDRs, or JIT access; confirm effective public reachability before tightening.",
            incomplete_reason=None if topo_complete else "Topology NSG projection truncated or incomplete.",
        )
    )

    # Subnets without NSGs
    all_subnets = [s for t in topology_obs for s in t.get("subnets", [])]
    no_nsg_subnets = [
        f"{s.get('vnetId')}/subnets/{s.get('subnetName')}"
        for s in all_subnets
        if str(s.get("subnetName") or "").lower() not in EXEMPT_NSG_SUBNETS and not str(s.get("nsgId") or "").strip()
    ]
    rules.append(
        _qw_rule(
            "SE-SUBNET-NO-NSG",
            "Security",
            "SE:06",
            "Non-gateway subnets without an associated Network Security Group",
            status=("observed" if topo_complete else "unknown") if all_subnets else ("not_applicable" if topo_complete else "unknown"),
            impact="Medium",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(all_subnets),
            affected_ids=no_nsg_subnets,
            provenance="_meta/scalar-topology.json#subnets",
            remediation_hint="Associate least-privilege NSGs to workload subnets (excluding GatewaySubnet, AzureFirewallSubnet, AzureBastionSubnet).",
            incomplete_reason=None if topo_complete else "Topology subnet projection truncated or incomplete.",
        )
    )

    # VMs with direct Public IPs
    vm_nics = [r for r in ext_items if str(r.get("type", "")).lower() == "microsoft.network/networkinterfaces" and r.get("nicAttachedVm") is True]
    vm_pip_ids = [str(r.get("nicVmId") or r["id"]) for r in vm_nics if r.get("nicHasPublicIp") is True]
    rules.append(
        _qw_rule(
            "SE-VM-DIRECT-PIP",
            "Security",
            "SE:06",
            "Virtual Machines attached directly to Public IP addresses",
            status=("observed" if ext_complete else "unknown") if vm_nics else "not_applicable",
            impact="High",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(vm_nics),
            affected_ids=vm_pip_ids,
            provenance="_meta/controls-evidence.json#extended.waf_compute_items",
            remediation_hint="Remove direct VM Public IPs and route admin via Azure Bastion and egress via NAT Gateway / Azure Firewall.",
            incomplete_reason=None if ext_complete else "NIC evidence incomplete.",
        )
    )

    # Defender for Cloud Free-tier plans
    pricings_complete = bool(extended_obs) and all(e.get("defender_pricings_error") is None for e in extended_obs)
    free_plans = [
        p["id"] for e in extended_obs for p in e.get("defender_pricings", [])
        if str(p.get("pricingTier") or "").lower() == "free"
        and str(p.get("name") or "").lower() in ("virtualmachines", "storageaccounts", "keyvaults", "appservices", "sqlservers", "containers")
    ]
    rules.append(
        _qw_rule(
            "SE-DEFENDER-FREE-TIER",
            "Security",
            "SE:10",
            "Microsoft Defender for Cloud workload plans on Free tier",
            status="observed" if pricings_complete else "unknown",
            impact="High",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=sum(len(e.get("defender_pricings", [])) for e in extended_obs),
            affected_ids=free_plans,
            provenance="_meta/controls-evidence.json#extended.defender_pricings",
            remediation_hint="Enable Standard Defender plans on production Key Vaults, Storage, Servers, SQL, App Services, and Containers (review per-resource pricing).",
            incomplete_reason=None if pricings_complete else "Defender pricing query unauthorized or incomplete.",
        )
    )

    # ── 2. RELIABILITY (RE) ─────────────────────────────────────────────────
    locks_complete = bool(extended_obs) and all(e.get("locks_error") is None for e in extended_obs)
    all_locks = [lk for e in extended_obs for lk in e.get("locks", [])]
    stateful_targets = [r for r in all_inv if str(r.get("type", "")).lower() in STATEFUL_LOCK_TYPES]
    unlocked_stateful = [r["id"] for r in stateful_targets if not _is_covered_by_lock(r["id"], all_locks)]
    locks_evidence_ok = locks_complete and inv_complete
    locks_context_gated = bool(stateful_targets) and locks_evidence_ok and is_low_risk_non_prod
    rules.append(
        _qw_rule(
            "RE-MISSING-LOCKS",
            "Reliability",
            "RE:07",
            "Stateful data/security resources without CanNotDelete lock (including inherited sub/RG locks)"
            + (" [non-prod scope]" if is_low_risk_non_prod else " [verify prod criticality]"),
            status=(
                "not_applicable"
                if (not stateful_targets or locks_context_gated)
                else ("observed" if locks_evidence_ok else "unknown")
            ),
            impact="High",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(stateful_targets),
            affected_ids=[] if locks_context_gated else unlocked_stateful,
            provenance="_meta/controls-evidence.json#extended.locks",
            remediation_hint="Apply CanNotDelete locks at production RG or stateful resource scope after confirming CI/CD automation compatibility.",
            incomplete_reason=None if locks_evidence_ok else "Lock probe unauthorized or inventory incomplete.",
            context_reason=(
                f"Marked not_applicable due to workload_context.environment_tier={wctx['env_tier']} (low-risk non-prod)."
                if locks_context_gated
                else None
            ),
            context_excluded_count=len(unlocked_stateful) if locks_context_gated else None,
        )
    )

    basic_skus = [
        r["id"] for r in ext_items
        if str(r.get("type", "")).lower() in ("microsoft.network/publicipaddresses", "microsoft.network/loadbalancers")
        and str(r.get("skuName") or "").lower() == "basic"
    ]
    rules.append(
        _qw_rule(
            "RE-BASIC-SKU-RETIRING",
            "Reliability",
            "RE:05",
            "Legacy Basic SKU Public IPs or Load Balancers (retired / non-zone-redundant)",
            status="observed" if ext_complete else "unknown",
            impact="High",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=sum(1 for r in ext_items if str(r.get("type", "")).lower() in ("microsoft.network/publicipaddresses", "microsoft.network/loadbalancers")),
            affected_ids=basic_skus,
            provenance="_meta/controls-evidence.json#extended.waf_compute_items",
            remediation_hint="Upgrade Basic Public IPs and Basic Load Balancers to Standard SKU with zone redundancy.",
            incomplete_reason=None if ext_complete else "Extended networking evidence incomplete.",
        )
    )

    # App Service alwaysOn / healthCheckPath (explicit non-null values only; exclude Free/Shared/Consumption)
    eligible_asps = {
        r["id"].lower(): str(r.get("skuTier") or "").lower()
        for r in ext_items
        if str(r.get("type", "")).lower() == "microsoft.web/serverfarms"
    }
    web_sites = [
        r for r in cfg_items
        if str(r.get("type", "")).lower() == "microsoft.web/sites"
        and "functionapp" not in str(r.get("resourceKind") or "").lower()
    ]
    app_resilience_ids = [
        r["id"] for r in web_sites
        if r.get("alwaysOn") is False
    ]
    rules.append(
        _qw_rule(
            "RE-APP-ALWAYSON",
            "Reliability",
            "RE:06",
            "Eligible App Service apps with alwaysOn explicitly set to false (null siteConfig treated as unknown)",
            status=("observed" if cfg_complete else "unknown") if web_sites else "not_applicable",
            impact="Medium",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(web_sites),
            affected_ids=app_resilience_ids,
            provenance="_meta/controls-evidence.json#configuration",
            remediation_hint="Enable alwaysOn=true and configure healthCheckPath on Basic+ App Service apps to prevent cold-start drops.",
            incomplete_reason=None if cfg_complete else "Configuration evidence incomplete.",
        )
    )

    # Separate Azure VMs backup (RecoveryServicesResources) from Azure SQL DB/MI (built-in backup redundancy)
    vms = [r for r in ext_items if str(r.get("type", "")).lower() == "microsoft.compute/virtualmachines"]
    protected_sources = {str(b.get("sourceResourceId") or "").lower() for b in bkp_items if b.get("sourceResourceId")}
    unprotected_vms = [v["id"] for v in vms if v["id"].lower() not in protected_sources]
    rules.append(
        _qw_rule(
            "RE-VM-UNPROTECTED-BACKUP",
            "Reliability",
            "RE:09",
            "Azure VMs with no observed Recovery Services protected item in authorized scope",
            status=("observed" if (rec_complete and ext_complete) else "unknown") if vms else "not_applicable",
            impact="High",
            effort="1-4h",
            rollout_risk="Low-risk config",
            evaluated_count=len(vms),
            affected_ids=unprotected_vms,
            provenance="_meta/diagnostics-recovery-evidence.json#recovery.protected_items",
            remediation_hint="Enroll production VMs in Azure Backup (verify if backup vaults live outside authorized scope first).",
            incomplete_reason=None if (rec_complete and ext_complete) else "Recovery protected-item evidence incomplete.",
        )
    )

    sql_dbs = [r for r in rec_items if str(r.get("type", "")).lower() in ("microsoft.sql/managedinstances", "microsoft.sql/servers/databases")]
    sql_lrs_ids = [
        r["id"] for r in sql_dbs
        if str(r.get("currentBackupStorageRedundancy") or "").lower() in ("local", "locallyredundant")
    ]
    sql_lrs_context_gated = bool(sql_dbs) and rec_complete and is_low_risk_non_prod
    rules.append(
        _qw_rule(
            "RE-SQL-BACKUP-LRS",
            "Reliability",
            "RE:09",
            "Azure SQL DB / SQL MI built-in automated backups using Local (LRS) redundancy",
            status=(
                "not_applicable"
                if (not sql_dbs or sql_lrs_context_gated)
                else ("observed" if rec_complete else "unknown")
            ),
            impact="High",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(sql_dbs),
            affected_ids=[] if sql_lrs_context_gated else sql_lrs_ids,
            provenance="_meta/diagnostics-recovery-evidence.json#recovery.items",
            remediation_hint="Switch built-in SQL backup storage redundancy to Zone-redundant (ZRS) or Geo-redundant (GRS) for production RPO/DR targets.",
            incomplete_reason=None if rec_complete else "Recovery evidence incomplete.",
            context_reason=(
                f"Marked not_applicable due to workload_context.environment_tier={wctx['env_tier']} (low-risk non-prod)."
                if sql_lrs_context_gated
                else None
            ),
            context_excluded_count=len(sql_lrs_ids) if sql_lrs_context_gated else None,
        )
    )

    rsvs = [r for r in rec_items if str(r.get("type", "")).lower() == "microsoft.recoveryservices/vaults"]
    rsv_soft_ids = [
        r["id"] for r in rsvs
        if (r.get("rsvSoftDelete") and str(r.get("rsvSoftDelete")).lower() != "alwayson")
        or (r.get("rsvImmutability") and str(r.get("rsvImmutability")).lower() != "locked")
    ]
    rules.append(
        _qw_rule(
            "RE-RSV-IMMUTABILITY",
            "Reliability",
            "RE:09",
            "Recovery Services Vaults without AlwaysOn soft delete or Locked immutability",
            status=("observed" if rec_complete else "unknown") if rsvs else "not_applicable",
            impact="High",
            effort="<1h",
            rollout_risk="Irreversible / Governance approval",
            evaluated_count=len(rsvs),
            affected_ids=rsv_soft_ids,
            provenance="_meta/diagnostics-recovery-evidence.json#recovery.items",
            remediation_hint="Confirm retention governance before locking immutability/AlwaysOn soft delete (irreversible once locked).",
            incomplete_reason=None if rec_complete else "Recovery evidence incomplete.",
        )
    )

    eol_app_ids = [
        r["id"] for r in cfg_items
        if str(r.get("type", "")).lower() == "microsoft.web/sites"
        and any(tok in str(r.get("linuxFxVersion") or "").lower() for tok in EOL_APP_RUNTIMES)
    ]
    rules.append(
        _qw_rule(
            "RE-EOL-RUNTIME",
            "Reliability",
            "RE:08",
            "App Service workloads running explicit EOL language runtimes",
            status=("observed" if cfg_complete else "unknown") if web_sites else "not_applicable",
            impact="High",
            effort="1-2d",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(web_sites),
            affected_ids=eol_app_ids,
            provenance="_meta/controls-evidence.json#configuration",
            remediation_hint="Upgrade EOL Node/Python/.NET/PHP runtime stacks in staging slot first, then swap to production.",
            incomplete_reason=None if cfg_complete else "Configuration evidence incomplete.",
        )
    )

    # ── 3. COST OPTIMIZATION (CO) ───────────────────────────────────────────
    orphan_ids: list[str] = []
    for r in ext_items:
        rt = str(r.get("type", "")).lower()
        if (
            (rt == "microsoft.compute/disks" and str(r.get("diskState") or "").lower() == "unattached")
            or (rt == "microsoft.network/publicipaddresses" and r.get("pipAttached") is False)
            or (rt == "microsoft.network/networkinterfaces" and r.get("nicAttachedVm") is False and r.get("nicAttachedPe") is False)
            or (rt == "microsoft.web/serverfarms" and r.get("aspNumberOfSites") == 0)
            or (rt == "microsoft.compute/virtualmachines" and str(r.get("vmPowerState") or "").lower() == "powerstate/stopped")
        ):
            orphan_ids.append(r["id"])
    rules.append(
        _qw_rule(
            "CO-ORPHANED-RESOURCES",
            "Cost Optimization",
            "CO:07",
            "Orphaned/idle resources (unattached disks, unassociated PIPs, orphaned NICs, empty ASPs, stopped-not-deallocated VMs)",
            status="observed" if ext_complete else "unknown",
            impact="High",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(ext_items),
            affected_ids=orphan_ids,
            provenance="_meta/controls-evidence.json#extended.waf_compute_items",
            remediation_hint="Verify no DR/snapshot dependency, then delete unattached disks/PIPs/NICs/empty ASPs and deallocate stopped VMs.",
            incomplete_reason=None if ext_complete else "Extended compute/network evidence incomplete.",
        )
    )

    ahb_ids: list[str] = []
    for r in ext_items:
        if (
            str(r.get("type", "")).lower() == "microsoft.compute/virtualmachines"
            and str(r.get("vmOsType") or "").lower() == "windows"
            and not str(r.get("vmLicenseType") or "").strip()
        ):
            ahb_ids.append(r["id"])
    for r in cfg_items:
        if (
            str(r.get("type", "")).lower() in ("microsoft.sql/managedinstances", "microsoft.sql/servers/databases")
            and str(r.get("sqlLicenseType") or "").lower() == "licenseincluded"
        ):
            ahb_ids.append(r["id"])
    rules.append(
        _qw_rule(
            "CO-HYBRID-BENEFIT",
            "Cost Optimization",
            "CO:05",
            "Windows VMs or SQL resources without Azure Hybrid Benefit (verify Software Assurance eligibility)",
            status="observed" if (cfg_complete and ext_complete) else "unknown",
            impact="High",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(vms) + len(sql_dbs),
            affected_ids=ahb_ids,
            provenance="_meta/controls-evidence.json#configuration+extended",
            remediation_hint="If customer holds eligible Windows Server/SQL Software Assurance, enable Azure Hybrid Benefit (no workload restart required).",
            incomplete_reason=None if (cfg_complete and ext_complete) else "Configuration evidence incomplete.",
        )
    )

    budgets_complete = bool(extended_obs) and all(e.get("budgets_error") is None for e in extended_obs)
    no_budget_subs = [e["scope"] for e in extended_obs if not e.get("budgets")]
    rules.append(
        _qw_rule(
            "CO-MISSING-BUDGETS",
            "Cost Optimization",
            "CO:04",
            "Subscriptions with no Azure Cost Budget configured",
            status="observed" if budgets_complete else "unknown",
            impact="Medium",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(extended_obs),
            affected_ids=no_budget_subs if budgets_complete else [],
            provenance="_meta/controls-evidence.json#extended.budgets",
            remediation_hint="Create monthly Cost Budgets with 80%/100% actual and forecasted alert thresholds linked to an Action Group.",
            incomplete_reason=None if budgets_complete else "Budget probe unauthorized or unavailable.",
        )
    )

    # Advisor Cost recommendations (preserving currency and attribution; never summing overlaps)
    adv_complete = bool(advisor_obs) and all(a.get("error") is None for a in advisor_obs)
    adv_cost_items = [
        item for a in advisor_obs for item in a.get("items", [])
        if str(item.get("category") or "").lower() == "cost"
    ]
    excluded_commitment_items = (
        [item for item in adv_cost_items if _should_exclude_commitment_item(item, wctx)]
        if adv_complete
        else []
    )
    active_adv_cost_items = (
        [item for item in adv_cost_items if not _should_exclude_commitment_item(item, wctx)]
        if adv_complete
        else adv_cost_items
    )
    advisory_savings = [
        {
            "resource_id": item.get("targetResourceId") or item.get("id"),
            "annual_savings": item.get("annualSavingsAmount"),
            "currency": item.get("savingsCurrency"),
            "problem": item.get("problem"),
        }
        for item in active_adv_cost_items[:10]
        if isinstance(item.get("annualSavingsAmount"), (int, float)) and item["annualSavingsAmount"] > 0
    ]
    adv_all_excluded = bool(excluded_commitment_items) and not active_adv_cost_items
    adv_context_basis_parts = []
    if is_lab_or_sandbox:
        adv_context_basis_parts.append(f"environment_tier={wctx['env_tier']}")
    if wctx["lifecycle"] in {"ephemeral", "decommissioning"}:
        adv_context_basis_parts.append(f"lifecycle={wctx['lifecycle']}")
    if isinstance(wctx["lifespan_months"], int) and not isinstance(wctx["lifespan_months"], bool):
        adv_context_basis_parts.append(f"expected_lifespan_months={wctx['lifespan_months']}")
    adv_context_reason = (
        f"Excluded {len(excluded_commitment_items)} commitment/reservation Advisor item(s) due to workload_context ({', '.join(adv_context_basis_parts)}); non-commitment and unclassified items remain active."
        if excluded_commitment_items
        else None
    )
    rules.append(
        _qw_rule(
            "CO-ADVISOR-SAVINGS",
            "Cost Optimization",
            "CO:07",
            "Active Azure Advisor Cost Optimization recommendations",
            status=("not_applicable" if adv_all_excluded else "observed") if adv_complete else "unknown",
            impact="High",
            effort="1-4h",
            rollout_risk="Low-risk config",
            evaluated_count=len(adv_cost_items),
            affected_ids=[str(i.get("targetResourceId") or i.get("id")) for i in active_adv_cost_items],
            provenance="_meta/advisor-defender-evidence.json#advisor",
            remediation_hint="Review Advisor Cost recommendations individually (do not sum overlapping right-size + reservation savings).",
            incomplete_reason=None if adv_complete else "Advisor evidence incomplete.",
            advisory_savings=advisory_savings or None,
            context_reason=adv_context_reason,
            context_excluded_count=len(excluded_commitment_items) if excluded_commitment_items else None,
        )
    )

    # ── 4. OPERATIONAL EXCELLENCE (OE) ──────────────────────────────────────
    act_alerts = [r for r in ops_items if str(r.get("type", "")).lower() == "microsoft.insights/activitylogalerts"]
    has_svc_health = any(
        "servicehealth" in str(r.get("alertConditions") or "").lower() and r.get("enabled") is not False
        for r in act_alerts
    )
    rules.append(
        _qw_rule(
            "OE-SERVICE-HEALTH-ALERTS",
            "Operational Excellence",
            "OE:07",
            "Missing active Azure Service Health activity log alerts",
            status="observed" if ops_complete else "unknown",
            impact="High",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(operations_obs),
            affected_ids=[o["scope"] for o in operations_obs] if (ops_complete and not has_svc_health) else [],
            provenance="_meta/diagnostics-recovery-evidence.json#operations",
            remediation_hint="Create subscription-level Service Health activity log alerts routed to an active Action Group.",
            incomplete_reason=None if ops_complete else "Operations evidence incomplete.",
        )
    )

    # Action Groups with zero receivers across ALL receiver types
    action_groups = [r for r in ops_items if str(r.get("type", "")).lower() == "microsoft.insights/actiongroups"]
    empty_ags = [r["id"] for r in action_groups if r.get("totalReceivers") == 0]
    rules.append(
        _qw_rule(
            "OE-EMPTY-ACTION-GROUPS",
            "Operational Excellence",
            "OE:07",
            "Monitor Action Groups with zero configured receivers across all receiver channels",
            status=("observed" if ops_complete else "unknown") if action_groups else "not_applicable",
            impact="Medium",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(action_groups),
            affected_ids=empty_ags,
            provenance="_meta/diagnostics-recovery-evidence.json#operations",
            remediation_hint="Add email, ITSM, webhook, or ARM-role receivers to empty Action Groups or remove unused ones.",
            incomplete_reason=None if ops_complete else "Operations evidence incomplete.",
        )
    )

    # Classic (deprecated) Application Insights
    appis = [r for r in ops_items if str(r.get("type", "")).lower() == "microsoft.insights/components"]
    classic_appis = [r["id"] for r in appis if not str(r.get("workspaceResourceId") or "").strip()]
    rules.append(
        _qw_rule(
            "OE-CLASSIC-APP-INSIGHTS",
            "Operational Excellence",
            "OE:07",
            "Deprecated Classic Application Insights resources (migrate to Workspace-based)",
            status=("observed" if ops_complete else "unknown") if appis else "not_applicable",
            impact="Medium",
            effort="<1h",
            rollout_risk="Low-risk config",
            evaluated_count=len(appis),
            affected_ids=classic_appis,
            provenance="_meta/diagnostics-recovery-evidence.json#operations",
            remediation_hint="Link Classic Application Insights instances to a central Log Analytics workspace.",
            incomplete_reason=None if ops_complete else "Operations evidence incomplete.",
        )
    )

    # Missing Diagnostic Settings on security/critical resources (suppressed if capped!)
    diag_capped = any(o.get("error") == "diag_target_cap_exceeded" for o in operations_obs)
    diag_by_id = {
        str(d.get("resource_id") or "").lower(): d.get("settings", [])
        for o in operations_obs
        for d in o.get("diagnostic_settings", [])
    }
    diag_critical_missing = [
        rid for rid, settings in diag_by_id.items()
        if any(f"/providers/{t}/" in rid for t in DIAG_CRITICAL_TYPES) and not settings
    ]
    rules.append(
        _qw_rule(
            "OE-MISSING-DIAGNOSTICS",
            "Operational Excellence",
            "OE:07",
            "Security/critical resources with zero Diagnostic Settings configured",
            status="observed" if (ops_complete and not diag_capped) else "unknown",
            impact="High",
            effort="1-4h",
            rollout_risk="Low-risk config",
            evaluated_count=len(diag_by_id),
            affected_ids=diag_critical_missing if (ops_complete and not diag_capped) else [],
            provenance="_meta/diagnostics-recovery-evidence.json#operations.diagnostic_settings",
            remediation_hint="Configure Diagnostic Settings on Key Vault, Firewall, App Gateway, SQL, Storage, AKS, and App Service to ship audit logs to central LAW.",
            incomplete_reason="Diagnostic sampling was capped or incomplete." if (diag_capped or not ops_complete) else None,
        )
    )

    # Privacy-safe tagging hygiene (boolean key presence only)
    untagged_ids = [
        r["id"] for r in all_inv
        if r.get("hasOwnerTag") is False and r.get("hasEnvTag") is False and r.get("hasCostCenterTag") is False
    ]
    rules.append(
        _qw_rule(
            "OE-TAGGING-HYGIENE",
            "Operational Excellence",
            "OE:04",
            "Resources missing Owner, Environment, and CostCenter tag keys",
            status="observed" if (inv_complete and cfg_complete) else "unknown",
            impact="Medium",
            effort="1-4h",
            rollout_risk="Low-risk config",
            evaluated_count=len(all_inv),
            affected_ids=untagged_ids,
            provenance="_meta/live-inventory.json",
            remediation_hint="Apply standard Owner/Environment/CostCenter tags via IaC and enforce via Azure Policy Modify/Audit.",
            incomplete_reason=None if (inv_complete and cfg_complete) else "Inventory incomplete.",
        )
    )

    # ── 5. PERFORMANCE EFFICIENCY (PE) ──────────────────────────────────────
    autoscale_targets = {
        str(r.get("autoscaleTargetId") or "").lower()
        for r in ops_items
        if str(r.get("type", "")).lower() == "microsoft.insights/autoscalesettings" and r.get("enabled") is not False
    }
    prod_asps = [
        r for r in ext_items
        if str(r.get("type", "")).lower() == "microsoft.web/serverfarms"
        and str(r.get("skuTier") or "").lower() not in ("free", "shared", "dynamic", "consumption", "")
        and (r.get("aspNumberOfSites") or 0) > 0
    ]
    no_autoscale_asps = [r["id"] for r in prod_asps if r["id"].lower() not in autoscale_targets]
    rules.append(
        _qw_rule(
            "PE-MISSING-AUTOSCALE",
            "Performance Efficiency",
            "PE:05",
            "Active Standard/Premium App Service Plans without Azure Monitor Autoscale rules",
            status=("observed" if (ext_complete and ops_complete) else "unknown") if prod_asps else "not_applicable",
            impact="High",
            effort="1-4h",
            rollout_risk="Low-risk config",
            evaluated_count=len(prod_asps),
            affected_ids=no_autoscale_asps,
            provenance="_meta/diagnostics-recovery-evidence.json#operations+extended",
            remediation_hint="Add CPU/memory/HTTP-queue Azure Monitor autoscale rules with min/max instance bounds on production App Service Plans.",
            incomplete_reason=None if (ext_complete and ops_complete) else "App Service Plan or autoscale evidence incomplete.",
        )
    )

    hdd_disks = [
        r["id"] for r in ext_items
        if str(r.get("type", "")).lower() == "microsoft.compute/disks"
        and str(r.get("diskState") or "").lower() == "attached"
        and str(r.get("skuName") or "").lower() == "standard_lrs"
    ]
    rules.append(
        _qw_rule(
            "PE-STANDARD-HDD-DISKS",
            "Performance Efficiency",
            "PE:06",
            "Attached VM disks using Standard HDD (Standard_LRS) instead of Standard/Premium SSD",
            status="observed" if ext_complete else "unknown",
            impact="Medium",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=sum(1 for r in ext_items if str(r.get("type", "")).lower() == "microsoft.compute/disks"),
            affected_ids=hdd_disks,
            provenance="_meta/controls-evidence.json#extended.waf_compute_items",
            remediation_hint="Migrate attached Standard HDD disks on active VMs to Standard SSD or Premium SSD during a brief maintenance window.",
            incomplete_reason=None if ext_complete else "Disk evidence incomplete.",
        )
    )

    legacy_vm_ids = [
        r["id"] for r in vms
        if any(str(r.get("vmSize") or "").lower().startswith(p) for p in LEGACY_VM_PREFIXES)
    ]
    rules.append(
        _qw_rule(
            "PE-LEGACY-VM-SKU",
            "Performance Efficiency",
            "PE:07",
            "Virtual Machines running legacy VM generations (A-series / Dv2 / DSv2)",
            status=("observed" if ext_complete else "unknown") if vms else "not_applicable",
            impact="Medium",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(vms),
            affected_ids=legacy_vm_ids,
            provenance="_meta/controls-evidence.json#extended.waf_compute_items",
            remediation_hint="Resize legacy VMs to current-generation v5/v6 SKUs for better CPU/network performance at comparable or lower cost.",
            incomplete_reason=None if ext_complete else "VM evidence incomplete.",
        )
    )

    no_accel_net_ids = [
        str(r.get("nicVmId") or r["id"])
        for r in vm_nics
        if r.get("enableAcceleratedNetworking") is False
    ]
    rules.append(
        _qw_rule(
            "PE-ACCELERATED-NETWORKING",
            "Performance Efficiency",
            "PE:06",
            "VM NICs with Accelerated Networking disabled (verify VM SKU/OS eligibility)",
            status=("observed" if ext_complete else "unknown") if vm_nics else "not_applicable",
            impact="Medium",
            effort="<1h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=len(vm_nics),
            affected_ids=no_accel_net_ids,
            provenance="_meta/controls-evidence.json#extended.waf_compute_items",
            remediation_hint="Confirm VM size supports Accelerated Networking (>= 2 vCPU on supported SKUs) and enable during a planned stop/deallocate window.",
            incomplete_reason=None if ext_complete else "NIC evidence incomplete.",
        )
    )

    # 7-day hourly utilization check (requires >= 70% coverage = 118 samples; sustained avg threshold, not single max spike)
    metrics_capped = any("metric_target_cap_exceeded" in (m.get("errors") or []) for m in metrics_obs)
    metrics_complete = bool(metrics_obs) and not metrics_capped and all(not m.get("errors") for m in metrics_obs)
    low_util_ids: list[str] = []
    high_util_ids: list[str] = []
    evaluated_metric_targets = 0
    for m in metrics_obs:
        for item in m.get("items", []):
            if item.get("status") != "ok":
                continue
            for series in item.get("metrics", []):
                mname = str(series.get("name") or "").lower()
                if "cpu" not in mname and "dtu" not in mname:
                    continue
                samples = int(series.get("sample_count") or 0)
                if samples < MIN_METRIC_SAMPLES_7D:
                    continue
                evaluated_metric_targets += 1
                avg_v = series.get("average")
                max_v = series.get("maximum")
                if isinstance(avg_v, (int, float)) and isinstance(max_v, (int, float)):
                    if avg_v < 5.0 and max_v < 20.0:
                        low_util_ids.append(item["resource_id"])
                    elif avg_v > 75.0:
                        high_util_ids.append(item["resource_id"])
    rules.append(
        _qw_rule(
            "CO-LOW-UTIL-CANDIDATES",
            "Cost Optimization",
            "CO:07",
            "Sustained low 7-day CPU/DTU utilization (avg < 5%, max < 20%; verify memory/IOPS before right-sizing)",
            status="observed" if (metrics_complete and evaluated_metric_targets > 0) else ("not_applicable" if metrics_complete else "unknown"),
            impact="High",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=evaluated_metric_targets,
            affected_ids=low_util_ids,
            provenance="_meta/metrics-evidence.json",
            remediation_hint="Verify memory, disk IOPS, and business peak windows before downsizing over-provisioned compute/database SKUs.",
            incomplete_reason=None if metrics_complete else "7-day metric collection capped or incomplete.",
        )
    )
    rules.append(
        _qw_rule(
            "PE-SUSTAINED-HIGH-UTIL",
            "Performance Efficiency",
            "PE:05",
            "Sustained high 7-day CPU/DTU utilization (avg > 75% across >= 70% hourly coverage)",
            status="observed" if (metrics_complete and evaluated_metric_targets > 0) else ("not_applicable" if metrics_complete else "unknown"),
            impact="High",
            effort="1-4h",
            rollout_risk="Requires client/traffic test",
            evaluated_count=evaluated_metric_targets,
            affected_ids=high_util_ids,
            provenance="_meta/metrics-evidence.json",
            remediation_hint="Scale out/up or add autoscale rules for sustained high-utilization compute/database targets.",
            incomplete_reason=None if metrics_complete else "7-day metric collection capped or incomplete.",
        )
    )

    by_pillar: dict[str, int] = {}
    for rule in rules:
        if rule["status"] == "observed" and rule["affected_count"] > 0:
            by_pillar[rule["pillar"]] = by_pillar.get(rule["pillar"], 0) + 1

    result: dict[str, Any] = {
        "collected_at": collected_at,
        "summary": {
            "total_rules": len(rules),
            "triggered_rules": sum(1 for r in rules if r["status"] == "observed" and r["affected_count"] > 0),
            "unknown_rules": sum(1 for r in rules if r["status"] == "unknown"),
            "triggered_by_pillar": by_pillar,
        },
        "rules": rules,
    }
    if wctx["raw"]:
        result["workload_context"] = wctx["raw"]
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-dir", type=Path, required=True, help="Path to agent-output/<project>")
    parser.add_argument(
        "--scope-file",
        type=Path,
        default=None,
        help="Path to assessment-scope.json (defaults to <project-dir>/_meta/assessment-scope.json)",
    )
    parser.add_argument("--as-of", default=None, help="Explicit ISO-8601 collection timestamp")
    parser.add_argument(
        "--max-diag-targets",
        type=int,
        default=100,
        help="Maximum resources per scope to sample for diagnostic settings (default: 100)",
    )
    parser.add_argument(
        "--max-metric-targets",
        type=int,
        default=100,
        help="Maximum resources per scope to sample for Azure Monitor metrics (default: 100)",
    )
    args = parser.parse_args(argv)
    try:
        project_dir = args.project_dir.resolve(strict=True)
        scope_path = (args.scope_file or (project_dir / "_meta/assessment-scope.json")).resolve(strict=True)
        scope_request = json.loads(scope_path.read_text(encoding="utf-8"))
        contract = collect_assessment_evidence(
            project_dir,
            scope_request,
            collected_at=args.as_of,
            max_diag_targets=args.max_diag_targets,
            max_metric_targets=args.max_metric_targets,
        )
        print(json.dumps({"valid": True, "coverage": contract["coverage"], "check_count": len(contract["checks"])}))
        return 0
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"valid": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
