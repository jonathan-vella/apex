#!/usr/bin/env python3
"""Unit tests for collect_mg_baseline.py and render_cached_governance.py project binding."""

from __future__ import annotations

import gzip
import json
import os
import sys
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import collect_mg_baseline as collector  # noqa: E402
import render_cached_governance as cached  # noqa: E402


def _make_sub_envelope(
    sub_id: str,
    *,
    status: str = "COMPLETE",
    findings: list[dict] | None = None,
    project: str = "governance-baseline",
    unresolved_scopes: list[dict] | None = None,
) -> dict:
    now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    items = findings if findings is not None else [
        {
            "policy_name": "Allowed locations",
            "classification": "blocker",
            "scope": f"/providers/Microsoft.Management/managementGroups/mg-root",
            "azurePropertyPath": "location",
            "bicepPropertyPath": "location",
        }
    ]
    blockers = sum(1 for f in items if f.get("classification") == "blocker")
    auto_rem = sum(1 for f in items if f.get("classification") == "auto-remediate")
    return {
        "schema_version": "governance-constraints-v1",
        "project": project,
        "subscription_id": sub_id,
        "discovered_at": now,
        "source": "github-actions-baseline",
        "discovery_status": status,
        "findings": items,
        "policies": items,
        "tags_required": [{"name": "env", "effect": "Deny"}],
        "allowed_locations": ["swedencentral"],
        "unresolved_scopes": unresolved_scopes or [],
        "discovery_summary": {
            "assignment_total": len(items),
            "blocker_count": blockers,
            "caller_identity_count": 0,
            "auto_remediate_count": auto_rem,
            "exempted_count": 0,
        },
        "discovery_metadata": {
            "discovered_at": now,
            "discovery_status": status,
            "ttl_days": 7,
            "source": "github-actions-baseline",
            "completeness_signature": "",
        },
    }


class CollectMgBaselineTests(unittest.TestCase):
    def test_paginated_descendants_and_exclusions_complete(self) -> None:
        sub_ok_1 = "11111111-1111-1111-1111-111111111111"
        sub_ok_2 = "22222222-2222-2222-2222-222222222222"
        sub_disabled = "33333333-3333-3333-3333-333333333333"
        sub_aad = "44444444-4444-4444-4444-444444444444"
        sub_skip = "55555555-5555-5555-5555-555555555555"

        def fake_rest(method: str, url: str):
            if method == "GET" and "descendants" in url and "page=2" not in url:
                return (
                    0,
                    {
                        "value": [
                            {"type": "/subscriptions", "name": sub_ok_1},
                            {"type": "/subscriptions", "name": sub_disabled},
                            {"type": "Microsoft.Management/managementGroups", "name": "child-mg"},
                        ],
                        "nextLink": "https://management.azure.com/providers/Microsoft.Management/managementGroups/mg-root/descendants?api-version=2021-04-01&page=2",
                    },
                    "",
                )
            if method == "GET" and "descendants" in url and "page=2" in url:
                return (
                    0,
                    {
                        "value": [
                            {"type": "/subscriptions", "name": sub_ok_2},
                            {"type": "/subscriptions", "name": sub_aad},
                            {"type": "/subscriptions", "name": sub_skip},
                        ]
                    },
                    "",
                )
            if method == "GET" and sub_ok_1 in url:
                return 0, {"state": "Enabled", "subscriptionPolicies": {"quotaId": "EnterpriseAgreement_2014-09-01"}}, ""
            if method == "GET" and sub_ok_2 in url:
                return 0, {"state": "Enabled", "subscriptionPolicies": {"quotaId": "EnterpriseAgreement_2014-09-01"}}, ""
            if method == "GET" and sub_disabled in url:
                return 0, {"state": "Disabled", "subscriptionPolicies": {"quotaId": "MSDN_2014-09-01"}}, ""
            if method == "GET" and sub_aad in url:
                return 0, {"state": "Enabled", "subscriptionPolicies": {"quotaId": "AAD_2015-09-01"}}, ""
            return 1, None, "unexpected url"

        def fake_discover(sub_id: str, out_path: Path, discover_script: Path):
            return 0, _make_sub_envelope(sub_id), ""

        baseline, errors = collector.collect_mg_baseline(
            "mg-root",
            skip_subscriptions=[sub_skip],
            rest_fn=fake_rest,
            discover_fn=fake_discover,
        )
        self.assertEqual(errors, [])
        self.assertEqual(collector.validate_baseline_envelope(baseline), [])
        self.assertEqual(baseline["coverage_status"], "COMPLETE")
        self.assertEqual(baseline["subscriptions_discovered"], 5)
        self.assertEqual(baseline["subscriptions_processed"], 2)
        self.assertEqual(baseline["subscriptions_skipped"], [sub_skip])
        reasons = {e["subscription_id"]: e["reason"] for e in baseline["subscriptions_excluded"]}
        self.assertEqual(reasons, {sub_disabled: "disabled", sub_aad: "AAD_quota"})
        self.assertEqual(baseline["summary"]["total_findings"], 2)
        self.assertEqual(baseline["summary"]["total_blockers"], 2)
        self.assertEqual(baseline["summary"]["subscriptions_complete"], 2)

    def test_failed_pagination_page_forces_partial(self) -> None:
        sub_1 = "11111111-1111-1111-1111-111111111111"

        def fake_rest(method: str, url: str):
            if method == "GET" and "descendants" in url and "page=2" not in url:
                return (
                    0,
                    {
                        "value": [{"type": "/subscriptions", "name": sub_1}],
                        "nextLink": "https://management.azure.com/providers/Microsoft.Management/managementGroups/mg-root/descendants?api-version=2021-04-01&page=2",
                    },
                    "",
                )
            if method == "GET" and "descendants" in url and "page=2" in url:
                return 1, None, "HTTP 403 Forbidden"
            return 0, {"state": "Enabled", "subscriptionPolicies": {"quotaId": "EA"}}, ""

        baseline, errors = collector.collect_mg_baseline(
            "mg-root",
            rest_fn=fake_rest,
            discover_fn=lambda sid, out, scr: (0, _make_sub_envelope(sid), ""),
        )
        self.assertTrue(errors)
        self.assertEqual(baseline["coverage_status"], "PARTIAL")
        self.assertEqual(collector.validate_baseline_envelope(baseline), [])

    def test_unreadable_and_ancestor_forbidden_force_partial(self) -> None:
        sub_unreadable = "11111111-1111-1111-1111-111111111111"
        sub_nested = "22222222-2222-2222-2222-222222222222"

        def fake_rest(method: str, url: str):
            if method == "GET" and "descendants" in url:
                return (
                    0,
                    {
                        "value": [
                            {"type": "/subscriptions", "name": sub_unreadable},
                            {"type": "/subscriptions", "name": sub_nested},
                        ]
                    },
                    "",
                )
            if sub_unreadable in url:
                return 1, None, "AuthorizationFailed"
            return 0, {"state": "Enabled", "subscriptionPolicies": {"quotaId": "EA"}}, ""

        def fake_discover(sub_id: str, out_path: Path, discover_script: Path):
            return (
                1,
                _make_sub_envelope(
                    sub_id,
                    status="PARTIAL",
                    unresolved_scopes=[{"scope": "/providers/Microsoft.Management/managementGroups/root-parent", "reason": "ancestor_scope_forbidden"}],
                ),
                "",
            )

        baseline, _ = collector.collect_mg_baseline("mg-child", rest_fn=fake_rest, discover_fn=fake_discover)
        self.assertEqual(baseline["coverage_status"], "PARTIAL")
        self.assertEqual(baseline["subscriptions_excluded"][0]["reason"], "unreadable")
        self.assertEqual(baseline["summary"]["subscriptions_complete"], 0)
        self.assertEqual(collector.validate_baseline_envelope(baseline), [])

    def test_empty_mg_is_valid_complete_baseline(self) -> None:
        baseline, errors = collector.collect_mg_baseline(
            "mg-empty",
            rest_fn=lambda m, u: (0, {"value": []}, ""),
            discover_fn=lambda sid, out, scr: (0, _make_sub_envelope(sid), ""),
        )
        self.assertEqual(errors, [])
        self.assertEqual(baseline["coverage_status"], "COMPLETE")
        self.assertEqual(baseline["subscriptions_discovered"], 0)
        self.assertEqual(collector.validate_baseline_envelope(baseline), [])

    def test_check_changed_skips_timestamp_only_churn(self) -> None:
        sub_1 = "11111111-1111-1111-1111-111111111111"
        env = _make_sub_envelope(sub_1)
        baseline_obj = {
            "schema_version": "governance-baseline-v1",
            "generated_at": "2026-12-01T00:00:00Z",
            "management_group_id": "mg-root",
            "coverage_status": "COMPLETE",
            "subscriptions_discovered": 1,
            "subscriptions_processed": 1,
            "subscriptions_skipped": [],
            "subscriptions_excluded": [],
            "summary": {
                "total_findings": 1,
                "total_blockers": 1,
                "total_auto_remediate": 0,
                "subscriptions_complete": 1,
            },
            "subscriptions": {sub_1: env},
        }
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(collector.Path, "cwd", return_value=Path(tmp)):
            out = Path(tmp) / "governance-policy-baseline.json.gz"
            collector.write_baseline_gz(baseline_obj, out)
            before_bytes = out.read_bytes()

            with mock.patch.object(collector, "collect_mg_baseline", return_value=(dict(baseline_obj, generated_at="2026-12-05T12:00:00Z"), [])):
                buf: list[str] = []
                with mock.patch.object(sys.stdout, "write", side_effect=buf.append):
                    rc = collector.main(["--management-group-id", "mg-root", "--out", str(out), "--check-changed"])
            self.assertEqual(rc, 0)
            status = json.loads("".join(buf).strip())
            self.assertFalse(status["changed"])
            self.assertEqual(out.read_bytes(), before_bytes)
            # Ensure stdout does not leak subscription IDs
            self.assertNotIn(sub_1, "".join(buf))

            # Aging baseline (>5d old) with identical policy content MUST still refresh to prevent TTL expiry
            stale_env = _make_sub_envelope(sub_1)
            stale_env["discovered_at"] = "2026-01-01T00:00:00Z"
            stale_env["discovery_metadata"]["discovered_at"] = "2026-01-01T00:00:00Z"
            stale_baseline = dict(baseline_obj, generated_at="2026-01-01T00:00:00Z", subscriptions={sub_1: stale_env})
            collector.write_baseline_gz(stale_baseline, out)
            with mock.patch.object(collector, "collect_mg_baseline", return_value=(baseline_obj, [])):
                buf_stale: list[str] = []
                with mock.patch.object(sys.stdout, "write", side_effect=buf_stale.append):
                    rc_stale = collector.main(["--management-group-id", "mg-root", "--out", str(out), "--check-changed"])
            self.assertEqual(rc_stale, 0)
            self.assertTrue(json.loads("".join(buf_stale).strip())["changed"])

    def test_write_baseline_refuses_linked_targets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            victim = Path(outside) / "victim"
            victim.write_text("keep", encoding="utf-8")
            try:
                (Path(tmp) / "baseline.json.gz").symlink_to(victim)
                (Path(tmp) / "data").symlink_to(outside, target_is_directory=True)
            except OSError:
                self.skipTest("symlinks unavailable")
            with mock.patch.object(collector.Path, "cwd", return_value=Path(tmp)):
                linked = [Path(tmp) / "baseline.json.gz", Path(tmp) / "data" / "new.json.gz"]
                if os.name != "nt":  # Windows collapses ".." before following links.
                    linked.append(Path(tmp) / "data" / ".." / "new.json.gz")
                for out in linked:
                    with self.assertRaises(ValueError):
                        collector.write_baseline_gz({}, out)
            self.assertEqual(victim.read_text(encoding="utf-8"), "keep")
            self.assertFalse((Path(outside) / "new.json.gz").exists())

    def test_out_must_stay_in_working_folder(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(collector.Path, "cwd", return_value=Path(tmp)):
            outside = str(Path(tmp).parent / "baseline.json.gz")
            for out in (outside, "../baseline.json.gz", "a.json.gz\nchanged=false"):
                with mock.patch.object(collector, "collect_mg_baseline") as collect, mock.patch.object(sys, "stderr"):
                    with self.assertRaises(SystemExit):
                        collector.main(["--management-group-id", "mg-root", "--out", out])
                collect.assert_not_called()

    def test_render_cached_governance_validates_project_binding(self) -> None:
        sub_1 = "11111111-1111-1111-1111-111111111111"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            # 1. Collector placeholder ("governance-baseline") binds cleanly to --project
            in_placeholder = tmp_path / "placeholder.json"
            in_placeholder.write_text(json.dumps(_make_sub_envelope(sub_1, project="governance-baseline")), encoding="utf-8")
            out_ok = tmp_path / "agent-output" / "demo-app" / "04-governance-constraints.json"
            buf_ok: list[str] = []
            with mock.patch.object(sys.stdout, "write", side_effect=buf_ok.append):
                rc = cached.main(["--in", str(in_placeholder), "--out", str(out_ok), "--project", "demo-app"])
            self.assertEqual(rc, 0)
            rendered = json.loads(out_ok.read_text(encoding="utf-8"))
            self.assertEqual(rendered["project"], "demo-app")

            # 2. Project-bound snapshot for another project fails with project-mismatch
            in_other = tmp_path / "other.json"
            in_other.write_text(json.dumps(_make_sub_envelope(sub_1, project="other-proj")), encoding="utf-8")
            out_bad = tmp_path / "agent-output" / "demo-app" / "04-governance-constraints-bad.json"
            buf_bad: list[str] = []
            with mock.patch.object(sys.stdout, "write", side_effect=buf_bad.append):
                rc_bad = cached.main(["--in", str(in_other), "--out", str(out_bad), "--project", "demo-app"])
            self.assertEqual(rc_bad, 2)
            self.assertEqual(json.loads("".join(buf_bad).strip())["error"], "project-mismatch")


if __name__ == "__main__":
    unittest.main()
