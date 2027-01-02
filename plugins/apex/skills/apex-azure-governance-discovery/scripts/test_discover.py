"""Unit tests for discover.py — no Azure account needed.

Tests exercise the pure-Python `discover()` entry point by injecting a fake
`az_rest` callable that returns hand-rolled JSON modelled on real Azure
Policy REST responses.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any, Callable

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
FIXTURES = HERE / "fixtures"

import discover  # noqa: E402
import render_governance  # noqa: E402

# --------------------------------------------------------------------------- #
# Helpers                                                                     #
# --------------------------------------------------------------------------- #


def _load(name: str) -> dict[str, Any]:
    return json.loads((FIXTURES / name).read_text())


def _router(mapping: dict[str, dict[str, Any]]) -> Callable[[str], dict[str, Any]]:
    """Return an `az_rest` fake that matches URL by longest-substring wins."""

    ordered = sorted(mapping.keys(), key=len, reverse=True)

    def call(url: str) -> dict[str, Any]:
        for key in ordered:
            if key in url:
                return mapping[key]
        return {"value": []}

    return call


EMPTY = {"value": []}


def _r1_location_policy(name: str = "locations") -> tuple[dict[str, Any], dict[str, Any]]:
    policy_id = f"/providers/Microsoft.Authorization/policyDefinitions/{name}"
    return ({
        "id": f"/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/{name}",
        "properties": {"scope": "/subscriptions/s", "policyDefinitionId": policy_id},
    }, {
        "id": policy_id,
        "properties": {
            "displayName": "Allowed locations",
            "parameters": {"allowedLocations": {"defaultValue": ["eastus", "westeurope"]}},
            "policyRule": {
                "if": {"field": "location", "notIn": "[parameters('allowedLocations')]"},
                "then": {"effect": "Deny"},
            },
        },
    })


@pytest.mark.parametrize("expiry,scope,expected", [
    ("2000-01-01T00:00:00Z", "/subscriptions/s", "blocker"),
    ("invalid", "/subscriptions/s", "blocker"),
    ("2099-01-01T00:00:00", "/subscriptions/s", "blocker"),
    ("2099-01-01T00:00:00Z", "/subscriptions/s/resourceGroups/one", "blocker"),
    (None, "/subscriptions/other", "blocker"),
    (None, "/subscriptions/s", "informational"),
    ("2099-01-01T00:00:00+02:00", "/SUBSCRIPTIONS/S", "informational"),
])
def test_r1_exemption_validity(expiry: str | None, scope: str, expected: str) -> None:
    assignment, definition = _r1_location_policy()
    exemption = {
        "id": f"{scope}/providers/Microsoft.Authorization/policyExemptions/waiver",
        "properties": {
            "policyAssignmentId": assignment["id"].upper(),
            "exemptionCategory": "Waiver", "expiresOn": expiry,
        },
    }
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]}, definition["id"] + "?": definition,
        "policyExemptions": {"value": [exemption]},
    }))
    assert envelope["findings"][0]["classification"] == expected
    assert bool(envelope["findings"][0]["exemption"]) == (expected == "informational")


def test_r1_overlapping_initiative_exemptions_and_parameters() -> None:
    assignment, definition = _r1_location_policy()
    set_id = "/providers/Microsoft.Management/managementGroups/corp/providers/Microsoft.Authorization/policySetDefinitions/set"
    assignment["properties"].update({
        "policyDefinitionId": set_id,
        "parameters": {"mode": {"value": "Deny"}, "regions": {"value": ["swedencentral"]}},
    })
    definition["properties"]["policyRule"]["then"]["effect"] = "[parameters('effect')]"
    definition["properties"]["parameters"]["effect"] = {"defaultValue": "Audit"}
    initiative = {"id": set_id, "properties": {"policyDefinitions": [
        {"policyDefinitionId": definition["id"], "policyDefinitionReferenceId": member,
         "parameters": {"effect": {"value": "[parameters('mode')]"},
                        "allowedLocations": {"value": "[parameters('regions')]"}}}
        for member in ["one", "two", "three"]
    ]}}
    exemptions = [{
        "id": f"/subscriptions/s/providers/Microsoft.Authorization/policyExemptions/{member}",
        "properties": {"policyAssignmentId": assignment["id"], "exemptionCategory": "Waiver",
                       "policyDefinitionReferenceIds": [member]},
    } for member in ["one", "two"]]
    mapping = {"policyAssignments": {"value": [assignment]}, definition["id"] + "?": definition,
               set_id + "?": initiative, "policyExemptions": {"value": exemptions}}
    for ordered in [exemptions, list(reversed(exemptions))]:
        mapping["policyExemptions"] = {"value": ordered}
        envelope = discover.discover("s", project="p", az_rest=_router(mapping))
        assert envelope["discovery_status"] == "COMPLETE"
        assert envelope["discovery_summary"]["exempted_count"] == 2
        assert envelope["discovery_summary"]["blocker_count"] == 1
        assert all(finding["required_value"] == ["swedencentral"] for finding in envelope["findings"])


@pytest.mark.parametrize("second_locations,expected", [(["westeurope"], []), (["swedencentral"], ["swedencentral"])])
def test_r1_location_precedence_and_intersection(second_locations: list[str], expected: list[str]) -> None:
    assignment, definition = _r1_location_policy()
    assignment["properties"]["parameters"] = {"allowedLocations": {"value": ["swedencentral"]}}
    second, second_definition = _r1_location_policy("second")
    second["properties"]["parameters"] = {"allowedLocations": {"value": second_locations}}
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment, second]},
        definition["id"] + "?": definition, second_definition["id"] + "?": second_definition,
    }))
    assert envelope["allowed_locations"] == expected
    assert envelope["findings"][0]["required_value"] == ["swedencentral"]


@pytest.mark.parametrize("restriction", ["scope", "notScopes", "resourceSelectors", "type", "enforcementMode"])
def test_r1_locations_preserve_applicability(restriction: str) -> None:
    assignment, definition = _r1_location_policy()
    if restriction == "scope":
        assignment["properties"]["scope"] += "/resourceGroups/one"
    elif restriction == "type":
        definition["properties"]["policyRule"]["if"] = {"allOf": [
            definition["properties"]["policyRule"]["if"],
            {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
        ]}
    else:
        assignment["properties"][restriction] = {
            "notScopes": ["/subscriptions/s/resourceGroups/one"],
            "resourceSelectors": [{"name": "one", "selectors": [{"kind": "resourceLocation", "in": ["eastus"]}]}],
            "enforcementMode": "DoNotEnforce",
        }[restriction]
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]}, definition["id"] + "?": definition,
    }))
    assert envelope["allowed_locations"] == []
    assert envelope["findings"][0]["required_value"] == ["eastus", "westeurope"]
    assert envelope["findings"][0]["scope"] == assignment["properties"]["scope"]


@pytest.mark.parametrize("definition_scope", ["/providers/Microsoft.Authorization", "/providers/Microsoft.Management/managementGroups/corp/providers/Microsoft.Authorization"])
def test_r1_parameterized_deny_and_missing_definition(definition_scope: str) -> None:
    policy_id = f"{definition_scope}/policyDefinitions/parameterized"
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/parameterized",
        "properties": {
            "scope": "/subscriptions/s",
            "policyDefinitionId": policy_id,
            "parameters": {"effect": {"value": "Deny"}},
        },
    }
    definition = {
        "id": policy_id,
        "properties": {
            "parameters": {"effect": {"defaultValue": "Audit"}},
            "policyRule": {"if": {"field": "location", "equals": "x"}, "then": {"effect": "[parameters('effect')]"}},
        },
    }
    mapping = {"policyAssignments": {"value": [assignment]}, policy_id + "?": definition}
    envelope = discover.discover("s", project="p", az_rest=_router(mapping))
    assert envelope["discovery_status"] == "COMPLETE"
    assert envelope["discovery_summary"]["blocker_count"] == 1
    del mapping[policy_id + "?"]
    envelope = discover.discover("s", project="p", az_rest=_router(mapping))
    assert envelope["discovery_status"] == "PARTIAL"


@pytest.mark.parametrize("effect,expected", [("[parameters('effect')]", "PARTIAL"), ("[concat('D', 'eny')]", "PARTIAL"), (None, "PARTIAL")])
def test_r1_unresolved_effect_is_partial(effect: str | None, expected: str) -> None:
    assignment, definition = _r1_location_policy()
    definition["properties"]["policyRule"]["then"]["effect"] = effect
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]}, definition["id"] + "?": definition,
    }))
    assert envelope["discovery_status"] == expected
    assert envelope["discovery_metadata"]["discovery_status"] == expected


@pytest.mark.parametrize("set_scope", ["/subscriptions/s", "/providers/Microsoft.Management/managementGroups/corp"])
@pytest.mark.parametrize("missing_member", [False, True])
def test_r1_custom_initiative_member_resolution(set_scope: str, missing_member: bool) -> None:
    assignment, definition = _r1_location_policy()
    definition["id"] = "/providers/Microsoft.Management/managementGroups/root/providers/Microsoft.Authorization/policyDefinitions/custom"
    set_id = f"{set_scope}/providers/Microsoft.Authorization/policySetDefinitions/custom"
    assignment["properties"]["policyDefinitionId"] = set_id
    initiative = {"id": set_id, "properties": {"policyDefinitions": [
        {"policyDefinitionId": definition["id"], "policyDefinitionReferenceId": "one"},
    ]}}
    mapping = {"policyAssignments": {"value": [assignment]}, set_id + "?": initiative}
    if set_scope == "/subscriptions/s":
        mapping[set_scope + "/providers/Microsoft.Authorization/policySetDefinitions?"] = {"value": [initiative]}
    if not missing_member:
        mapping[definition["id"] + "?"] = definition
    envelope = discover.discover("s", project="p", az_rest=_router(mapping))
    assert envelope["discovery_status"] == ("PARTIAL" if missing_member else "COMPLETE")
    assert envelope["discovery_summary"]["blocker_count"] == (0 if missing_member else 1)


def test_r1_effective_parameters_preserve_names() -> None:
    assignment, definition = _r1_location_policy()
    assignment["properties"]["parameters"] = {"allowedLocations": {"value": ["swedencentral"]}}
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]}, definition["id"] + "?": definition,
    }))
    assert envelope["findings"][0]["assignment_parameters"] == {"allowedLocations": ["swedencentral"]}


def test_r1_missing_initiative_members_is_partial() -> None:
    assignment, _ = _r1_location_policy()
    set_id = "/providers/Microsoft.Authorization/policySetDefinitions/missing-members"
    assignment["properties"]["policyDefinitionId"] = set_id
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]}, set_id + "?": {"id": set_id, "properties": {}},
    }))
    assert envelope["discovery_status"] == "PARTIAL"


def test_r1_unrelated_definition_response_is_not_substituted() -> None:
    assignment, definition = _r1_location_policy()
    requested_id = definition["id"]
    definition["id"] += "-unrelated"
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]}, requested_id + "?": {"value": [definition]},
    }))
    assert envelope["discovery_status"] == "PARTIAL"
    assert envelope["findings"] == []


def test_r1_cache_expired_exemption_is_not_fresh() -> None:
    assignment, definition = _r1_location_policy()
    exemption = {"id": "/subscriptions/s/providers/Microsoft.Authorization/policyExemptions/one", "properties": {
        "policyAssignmentId": assignment["id"], "exemptionCategory": "Waiver", "expiresOn": "2099-01-01T00:00:00Z",
    }}
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]}, definition["id"] + "?": definition,
        "policyExemptions": {"value": [exemption]},
    }))
    assert discover._cache_is_fresh(envelope)
    envelope["findings"][0]["exemption"]["expiresOn"] = "2000-01-01T00:00:00Z"
    assert not discover._cache_is_fresh(envelope)


def test_r1_later_page_change_is_partial() -> None:
    assignment, definition = _r1_location_policy()
    second, _ = _r1_location_policy("second")
    second["properties"]["policyDefinitionId"] = definition["id"]
    later_calls = 0

    def fake(url: str) -> dict[str, Any]:
        nonlocal later_calls
        if "page-two" in url:
            later_calls += 1
            return {"value": [second] if later_calls == 1 else []}
        if "policyAssignments" in url:
            return {"value": [assignment], "nextLink": "https://management.azure.com/page-two"}
        if definition["id"] + "?" in url:
            return definition
        return EMPTY

    assert discover.discover("s", project="p", az_rest=fake)["discovery_status"] == "PARTIAL"


def test_r1_location_name_is_not_evidence() -> None:
    assignment, definition = _r1_location_policy()
    definition["properties"]["policyRule"]["if"] = {"field": "type", "equals": "Microsoft.Storage/storageAccounts"}
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]}, definition["id"] + "?": definition,
    }))
    assert envelope["allowed_locations"] == []


def test_r1_mixed_location_scopes_have_no_universal_allowlist() -> None:
    assignment, definition = _r1_location_policy()
    second, second_definition = _r1_location_policy("scoped")
    second["properties"]["scope"] += "/resourceGroups/one"
    second["properties"]["parameters"] = {"allowedLocations": {"value": ["swedencentral"]}}
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment, second]},
        definition["id"] + "?": definition, second_definition["id"] + "?": second_definition,
    }))
    assert envelope["allowed_locations"] == []
    assert [finding["required_value"] for finding in envelope["findings"]] == [["eastus", "westeurope"], ["swedencentral"]]


@pytest.mark.parametrize("condition", [
    {"field": "location", "equals": "eastus"},
    {"anyOf": [{"field": "location", "equals": "eastus"}, {"field": "location", "equals": "westus"}]},
    {"not": {"field": "location", "equals": "eastus"}},
    {"allOf": [{"field": "location", "notIn": ["eastus", "westeurope"]},
               {"field": "location", "equals": "eastus"}]},
])
@pytest.mark.parametrize("scope", ["/subscriptions/s", "/subscriptions/s/resourceGroups/one"])
@pytest.mark.parametrize("mixed", [False, True])
def test_r1_unsupported_location_conditions_preserve_scope(condition: dict[str, Any], scope: str, mixed: bool) -> None:
    assignment, definition = _r1_location_policy("unsupported")
    assignment["properties"]["scope"] = scope
    definition["properties"]["policyRule"]["if"] = condition
    known_assignment, known_definition = _r1_location_policy("known")
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment, known_assignment] if mixed else [assignment]},
        definition["id"] + "?": definition, known_definition["id"] + "?": known_definition,
    }))
    assert envelope["discovery_status"] == "COMPLETE"
    assert envelope["allowed_locations"] == []
    finding = envelope["findings"][0]
    assert finding["classification"] == "blocker"
    assert finding["location_constraint_global"] is False
    assert finding["location_condition"] == condition
    assert finding["scope"] == scope
    if mixed:
        known_finding = envelope["findings"][1]
        assert known_finding["required_value"] == ["eastus", "westeurope"]
        assert known_finding["location_constraint_global"] is True
        assert known_finding["scope"] == "/subscriptions/s"


@pytest.mark.parametrize("expiry", ["2026-09-14T12:00:00Z", "2026-09-14T14:00:00+02:00"])
def test_r1_exemption_expiry_boundary(expiry: str) -> None:
    exemption = {"id": "/subscriptions/s/providers/Microsoft.Authorization/policyExemptions/one", "properties": {
        "policyAssignmentId": "assignment", "exemptionCategory": "Waiver", "expiresOn": expiry,
    }}
    candidates = discover._build_exemption_map([exemption])["assignment"]
    now = discover.datetime.fromisoformat("2026-09-14T12:00:00+00:00")
    assert discover._covering_exemption(candidates, "s", "/subscriptions/s", None, now) is None


def test_r1_cache_preview_uses_current_architecture(tmp_path: Path, monkeypatch: Any) -> None:
    out = tmp_path / "constraints.json"
    out.write_text(json.dumps(discover.discover("s", project="p", az_rest=_router({}))))
    monkeypatch.setattr(discover, "_default_check_auth", lambda: pytest.fail("cache must not authenticate"))
    monkeypatch.setattr(discover, "_extract_arch_resources", lambda path: [{"name": path}])
    rendered = []
    monkeypatch.setattr(discover, "_emit_preview_md", lambda envelope, path, **kwargs: rendered.append(kwargs))
    assert discover.main(["--project", "p", "--subscription", "s", "--out", str(out), "--arch", "changed.md"]) == 0
    assert rendered == [{"arch_resources": [{"name": "changed.md"}]}]


def test_r1_formal_governance_reuses_fresh_sibling_policy_feasibility_snapshot(tmp_path: Path, monkeypatch: Any) -> None:
    feasibility = tmp_path / "04-policy-feasibility.json"
    constraints = tmp_path / "04-governance-constraints.json"
    feasibility.write_text(json.dumps(discover.discover("s", project="p", az_rest=_router({}))))
    monkeypatch.setattr(discover, "_default_check_auth", lambda: pytest.fail("sibling cache hit must not authenticate"))
    monkeypatch.setattr(discover, "_extract_arch_resources", lambda path: [{"name": path}])
    rendered = []
    monkeypatch.setattr(discover, "_emit_preview_md", lambda envelope, path, **kwargs: rendered.append(kwargs))
    assert discover.main(["--project", "p", "--subscription", "s", "--out", str(constraints), "--arch", "02-arch.md"]) == 0
    assert constraints.exists()
    written = json.loads(constraints.read_text(encoding="utf-8"))
    assert written["_out_path"] == str(constraints)
    assert rendered == [{"arch_resources": [{"name": "02-arch.md"}]}]


def test_r1_retains_resolved_policy_rule_if_when_required_value_is_none() -> None:
    policy_id = "/providers/Microsoft.Authorization/policyDefinitions/custom-openai-sku-deny"
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/openai-sku-deny",
        "properties": {"scope": "/subscriptions/s", "policyDefinitionId": policy_id},
    }
    definition = {
        "id": policy_id,
        "properties": {
            "displayName": "Block OpenAI Provisioned Managed SKU",
            "policyRule": {
                "if": {
                    "allOf": [
                        {"field": "type", "equals": "Microsoft.CognitiveServices/accounts/deployments"},
                        {"field": "Microsoft.CognitiveServices/accounts/deployments/sku.name", "equals": "ProvisionedManaged"},
                    ]
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]},
        policy_id + "?": definition,
    }))
    finding = envelope["findings"][0]
    assert finding["required_value"] is None
    assert finding["policy_rule_if"] == definition["properties"]["policyRule"]["if"]


def test_blocker_with_required_value_keeps_rule_condition_in_preview(tmp_path: Path) -> None:
    policy_id = "/providers/Microsoft.Authorization/policyDefinitions/custom-sku-deny"
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/sku-deny",
        "properties": {"scope": "/subscriptions/s", "policyDefinitionId": policy_id},
    }
    definition = {
        "id": policy_id,
        "properties": {
            "displayName": "Block listed SKUs",
            "parameters": {"listOfAllowedSKUs": {"type": "Array", "defaultValue": ["Premium"]}},
            "policyRule": {
                "if": {"field": "Microsoft.Storage/storageAccounts/sku.name", "in": "[parameters('listOfAllowedSKUs')]"},
                "then": {"effect": "Deny"},
            },
        },
    }
    envelope = discover.discover("s", project="p", az_rest=_router({
        "policyAssignments": {"value": [assignment]},
        policy_id + "?": definition,
    }))
    assert envelope["findings"][0]["required_value"] == ["Premium"]
    out = tmp_path / "04-governance-constraints.json"
    render_governance.emit_preview_md(envelope, out)
    assert '"in":["Premium"]' in out.with_suffix(".preview.md").read_text(encoding="utf-8")


# --------------------------------------------------------------------------- #
# Pure-classification tests                                                   #
# --------------------------------------------------------------------------- #


def test_empty_tenant_returns_zero_findings():
    env = discover.discover(
        "00000000-0000-0000-0000-000000000000",
        project="empty",
        az_rest=_router({}),
    )
    assert env["discovery_status"] == "COMPLETE"
    assert env["findings"] == []
    assert env["discovery_summary"]["assignment_total"] == 0


def test_defender_auto_assignments_explicit_legacy_filter():
    defender_assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/defender-123",
        "name": "defender-123",
        "properties": {
            "displayName": "ASC Default",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policySetDefinitions/asc",
            "scope": "/subscriptions/s",
            "metadata": {"assignedBy": "Security Center"},
        },
    }
    mapping = {
        "policyAssignments": {"value": [defender_assignment]},
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping), include_defender_auto=False)
    assert env["discovery_summary"]["defender_auto_filtered"] == 1
    assert env["discovery_summary"]["assignment_kept"] == 0
    assert env["findings"] == []


def test_defender_filter_is_quiet_by_default(capsys):
    """Phase 6: default-quiet mode emits zero `filter: skipping` lines on stderr."""
    defender_assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/defender-123",
        "name": "defender-123",
        "properties": {
            "displayName": "ASC Default",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policySetDefinitions/asc",
            "scope": "/subscriptions/s",
            "metadata": {"assignedBy": "Security Center"},
        },
    }
    mapping = {"policyAssignments": {"value": [defender_assignment]}}
    discover.discover("s", project="p", az_rest=_router(mapping))
    err = capsys.readouterr().err
    matching = [line for line in err.splitlines() if line.startswith("filter: skipping")]
    assert matching == [], f"expected zero filter announcements on stderr, got: {matching}"


def test_defender_filter_is_verbose_when_opted_in(capsys):
    """Phase 6: --verbose restores per-assignment filter announcements."""
    defender_assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/defender-123",
        "name": "defender-123",
        "properties": {
            "displayName": "ASC Default",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policySetDefinitions/asc",
            "scope": "/subscriptions/s",
            "metadata": {"assignedBy": "Security Center"},
        },
    }
    mapping = {"policyAssignments": {"value": [defender_assignment]}}
    discover.discover("s", project="p", az_rest=_router(mapping), verbose=True, include_defender_auto=False)
    err = capsys.readouterr().err
    matching = [line for line in err.splitlines() if line.startswith("filter: skipping")]
    assert len(matching) == 1
    assert "ASC Default" in matching[0]


def test_defender_auto_retained_with_opt_in():
    defender_assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/defender-123",
        "name": "defender-123",
        "properties": {
            "displayName": "ASC Default",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/deny-public-blob",
            "scope": "/subscriptions/s",
            "metadata": {"assignedBy": "Security Center"},
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/deny-public-blob",
        "name": "deny-public-blob",
        "properties": {
            "displayName": "Deny public blob access",
            "metadata": {"category": "Storage"},
            "policyRule": {
                "if": {
                    "allOf": [
                        {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                        {
                            "field": "Microsoft.Storage/storageAccounts/allowBlobPublicAccess",
                            "equals": "true",
                        },
                    ]
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [defender_assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": {"value": []},
    }
    env = discover.discover(
        "s", project="p", include_defender_auto=True, az_rest=_router(mapping)
    )
    assert env["discovery_summary"]["defender_auto_filtered"] == 0
    assert env["discovery_summary"]["assignment_kept"] == 1
    assert len(env["findings"]) == 1
    assert env["findings"][0]["classification"] == "blocker"


def test_exempted_deny_downgrades_to_informational():
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/tls",
        "name": "tls",
        "properties": {
            "displayName": "Require TLS 1.2",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/tls",
            "scope": "/subscriptions/s",
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/tls",
        "name": "tls",
        "properties": {
            "displayName": "Require TLS 1.2 for Storage",
            "metadata": {"category": "Storage"},
            "policyRule": {
                "if": {
                    "allOf": [
                        {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                        {
                            "field": "Microsoft.Storage/storageAccounts/minimumTlsVersion",
                            "notEquals": "TLS1_2",
                        },
                    ]
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    exemption = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyExemptions/e1",
        "properties": {
            "policyAssignmentId": assignment["id"],
            "exemptionCategory": "Waiver",
            "expiresOn": "2099-12-31T23:59:59Z",
            "description": "Legacy workload waiver",
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": {"value": []},
        "policyExemptions": {"value": [exemption]},
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    f = env["findings"][0]
    assert f["classification"] == "informational"
    assert f["exemption"]["exemptionCategory"] == "Waiver"
    assert env["discovery_summary"]["exempted_count"] == 1
    assert env["discovery_summary"]["blocker_count"] == 0


def test_initiative_inherited_from_management_group():
    assignment = {
        "id": "/providers/Microsoft.Management/managementGroups/corp/providers/Microsoft.Authorization/policyAssignments/baseline",
        "name": "baseline",
        "properties": {
            "displayName": "Corp Baseline",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policySetDefinitions/corp-baseline",
            "scope": "/providers/Microsoft.Management/managementGroups/corp",
        },
    }
    member_def = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/req-tags",
        "name": "req-tags",
        "properties": {
            "displayName": "Require tag Environment",
            "metadata": {"category": "Tags"},
            "policyRule": {
                "if": {
                    "field": "tags['Environment']",
                    "exists": "false",
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    initiative = {
        "id": "/providers/Microsoft.Authorization/policySetDefinitions/corp-baseline",
        "name": "corp-baseline",
        "properties": {
            "policyDefinitions": [
                {
                    "policyDefinitionId": member_def["id"],
                    "policyDefinitionReferenceId": "m1",
                }
            ]
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "/subscriptions/s/providers/Microsoft.Authorization/policySetDefinitions": EMPTY,
        # MG-inherited initiative lives at tenant scope; discover.py fetches
        # it individually after seeing the assignment reference it.
        "/providers/Microsoft.Authorization/policySetDefinitions/corp-baseline": initiative,
        "/providers/Microsoft.Authorization/policyDefinitions/req-tags": member_def,
        "policyExemptions": EMPTY,
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    assert env["discovery_summary"]["management_group_inherited_count"] == 1
    assert len(env["findings"]) == 1
    f = env["findings"][0]
    assert f["classification"] == "blocker"
    assert f["category"] == "Tags"
    assert f["bicepPropertyPath"] == "resourceGroups::tags"
    assert f["pathSemantics"] == "tag-policy-non-property"


def test_modify_property_is_not_masked_by_tag_targeting_condition():
    definition = {"properties": {"policyRule": {
        "if": {"allOf": [
            {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
            {"field": "tags['SecurityControl']", "exists": "true"},
            {"field": "Microsoft.Storage/storageAccounts/networkAcls/defaultAction", "equals": "Allow"},
        ]},
        "then": {"effect": "modify", "details": {"operations": [
            {"operation": "addOrReplace", "field": "Microsoft.Storage/storageAccounts/allowBlobPublicAccess", "value": False},
        ]}},
    }}}
    result = discover._property_paths(definition, ["Microsoft.Storage/storageAccounts"])
    assert result == {
        "azurePropertyPath": "storageAccounts.allowBlobPublicAccess",
        "bicepPropertyPath": "storageAccounts::allowBlobPublicAccess",
    }
    assert discover._resource_types(definition) == ["Microsoft.Storage/storageAccounts"]


def test_deny_property_with_tag_condition_stays_resource_property():
    definition = {"properties": {"policyRule": {
        "if": {"allOf": [
            {"field": "tags['SecurityControl']", "exists": "true"},
            {"field": "Microsoft.Storage/storageAccounts/allowBlobPublicAccess", "equals": True},
        ]}, "then": {"effect": "Deny"},
    }}}
    assert discover._property_paths(definition, ["Microsoft.Storage/storageAccounts"])["azurePropertyPath"] == "storageAccounts.allowBlobPublicAccess"


def test_multiple_modify_properties_do_not_silently_select_one():
    definition = {"properties": {"policyRule": {
        "if": {"field": "tags['SecurityControl']", "exists": "true"},
        "then": {"effect": "modify", "details": {"operations": [
            {"field": "Microsoft.Storage/storageAccounts/allowBlobPublicAccess", "value": False},
            {"field": "Microsoft.Storage/storageAccounts/allowSharedKeyAccess", "value": False},
        ]}},
    }}}
    assert discover._property_paths(definition, ["Microsoft.Storage/storageAccounts"]) == {
        "azurePropertyPath": "", "bicepPropertyPath": "",
    }


def test_modify_tag_operation_remains_tag_mapping():
    definition = {"properties": {"policyRule": {
        "if": {"field": "type", "equals": "Microsoft.Resources/subscriptions/resourceGroups"},
        "then": {"effect": "modify", "details": {"operations": [
            {"field": "tags['SecurityControl']", "value": "enabled"},
        ]}},
    }}}
    assert discover._property_paths(definition, ["Microsoft.Resources/subscriptions/resourceGroups"])["pathSemantics"] == "tag-policy-non-property"


def test_category_defaults_to_uncategorized_when_missing():
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/custom",
        "name": "custom",
        "properties": {
            "displayName": "Custom",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/custom",
            "scope": "/subscriptions/s",
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/custom",
        "name": "custom",
        "properties": {
            "displayName": "Legacy custom def",
            # No metadata.category
            "policyRule": {
                "if": {"field": "type", "equals": "Microsoft.KeyVault/vaults"},
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    assert env["findings"][0]["category"] == "Uncategorized"


def test_audit_and_disabled_excluded_from_findings_but_counted():
    definition_audit = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/audit",
        "name": "audit",
        "properties": {
            "displayName": "Audit storage",
            "metadata": {"category": "Storage"},
            "policyRule": {
                "if": {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                "then": {"effect": "Audit"},
            },
        },
    }
    definition_disabled = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/disabled",
        "name": "disabled",
        "properties": {
            "displayName": "Disabled",
            "metadata": {"category": "Storage"},
            "policyRule": {
                "if": {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                "then": {"effect": "Disabled"},
            },
        },
    }
    assignments = [
        {
            "id": f"/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/{suffix}",
            "name": suffix,
            "properties": {
                "displayName": suffix,
                "policyDefinitionId": d["id"],
                "scope": "/subscriptions/s",
            },
        }
        for suffix, d in (("audit", definition_audit), ("disabled", definition_disabled))
    ]
    mapping = {
        "policyAssignments": {"value": assignments},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition_audit, definition_disabled]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    assert env["findings"] == []
    assert env["discovery_summary"]["audit_count"] == 1
    assert env["discovery_summary"]["disabled_count"] == 1


def test_pagination_follows_next_link():
    page1 = {
        "value": [
            {
                "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/a1",
                "name": "a1",
                "properties": {
                    "displayName": "a1",
                    "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/p1",
                    "scope": "/subscriptions/s",
                },
            }
        ],
        "nextLink": "https://management.azure.com/next-page-2",
    }
    page2 = {
        "value": [
            {
                "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/a2",
                "name": "a2",
                "properties": {
                    "displayName": "a2",
                    "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/p1",
                    "scope": "/subscriptions/s",
                },
            }
        ]
    }
    defn = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/p1",
        "name": "p1",
        "properties": {
            "displayName": "p1",
            "metadata": {"category": "Storage"},
            "policyRule": {
                "if": {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                "then": {"effect": "Deny"},
            },
        },
    }

    calls: list[str] = []

    def fake(url: str) -> dict[str, Any]:
        calls.append(url)
        if "next-page-2" in url:
            return page2
        if "policyAssignments" in url:
            return page1
        if "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions" in url:
            return {"value": [defn]}
        return EMPTY

    env = discover.discover("s", project="p", az_rest=fake)
    assert len(env["assignment_inventory"]) == 2
    assert len(env["findings"]) == 2
    assert any("next-page-2" in u for u in calls)
    assert env["discovery_status"] == "COMPLETE"


@pytest.mark.parametrize("change", ["id", "parameters", "missing-page", "cycle", "malformed"])
def test_r1_assignment_self_check_detects_drift(change: str) -> None:
    assignment, definition = _r1_location_policy()
    calls = 0

    def fake(url: str) -> dict[str, Any]:
        nonlocal calls
        if "policyAssignments" in url:
            calls += 1
            if calls == 1:
                return {"value": [assignment]}
            changed = json.loads(json.dumps(assignment))
            if change == "id":
                changed["id"] += "-replacement"
            elif change == "parameters":
                changed["properties"]["parameters"] = {"allowedLocations": {"value": ["eastus"]}}
            elif change == "missing-page":
                return {"value": []}
            elif change == "cycle":
                return {"value": [changed], "nextLink": url}
            elif change == "malformed":
                return {}
            return {"value": [changed]}
        if definition["id"] + "?" in url:
            return definition
        return EMPTY

    envelope = discover.discover("s", project="p", az_rest=fake)
    assert envelope["discovery_status"] == "PARTIAL"
    assert envelope["discovery_metadata"]["discovery_status"] == "PARTIAL"


def test_property_path_extraction_for_storage_tls():
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/tls",
        "name": "tls",
        "properties": {
            "displayName": "TLS",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/tls",
            "scope": "/subscriptions/s",
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/tls",
        "name": "tls",
        "properties": {
            "displayName": "Require TLS 1.2",
            "metadata": {"category": "Storage"},
            "parameters": {
                "minimumTlsVersion": {"defaultValue": "TLS1_2"},
            },
            "policyRule": {
                "if": {
                    "allOf": [
                        {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                        {
                            "field": "Microsoft.Storage/storageAccounts/minimumTlsVersion",
                            "notEquals": "TLS1_2",
                        },
                    ]
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    f = env["findings"][0]
    assert f["azurePropertyPath"] == "storageAccounts.minimumTlsVersion"
    assert f["bicepPropertyPath"] == "storageAccounts::minimumTlsVersion"
    assert f["required_value"] == "TLS1_2"


# --------------------------------------------------------------------------- #
# CLI-level tests                                                             #
# --------------------------------------------------------------------------- #


def test_cli_cache_hit_short_circuits(tmp_path, capsys, monkeypatch):
    out = tmp_path / "04-governance-constraints.json"
    out.write_text(
        json.dumps(
            {
                "schema_version": "governance-constraints-v1",
                "project": "p",
                "discovery_options": {"include_defender_auto": True},
                "subscription_id": "s",
                "discovered_at": discover.datetime.now(discover.timezone.utc).isoformat(),
                "discovery_metadata": {
                    "discovery_status": "COMPLETE",
                    "discovered_at": discover.datetime.now(discover.timezone.utc).isoformat(),
                    "ttl_days": 7,
                    "scope": {"subscription_id": "s", "management_groups": []},
                },
                "discovery_status": "COMPLETE",
                "discovery_summary": {
                    "assignment_total": 5,
                    "blocker_count": 1,
                    "auto_remediate_count": 1,
                    "exempted_count": 0,
                },
                "findings": [],
            }
        )
    )
    # Guard against ever calling az — the cache hit must short-circuit.
    monkeypatch.setattr(discover, "_default_get_subscription", lambda: pytest.fail("should not call az"))
    monkeypatch.setattr(discover, "_default_check_auth", lambda: pytest.fail("should not call az"))

    rc = discover.main(["--project", "p", "--subscription", "s", "--out", str(out)])
    captured = capsys.readouterr()
    first_line = captured.out.splitlines()[0]
    status = json.loads(first_line)
    assert rc == 0
    assert status["status"] == "COMPLETE"
    assert status["cache_hit"] is True
    assert status["blockers"] == 1
    assert status["auto_remediate"] == 1


def test_cli_refresh_bypasses_cache_and_writes_fresh_envelope(tmp_path, capsys, monkeypatch):
    out = tmp_path / "04-governance-constraints.json"
    out.write_text(json.dumps({
        "discovery_status": "COMPLETE",
        "findings": [],
        "discovery_metadata": {
            "discovery_status": "COMPLETE",
            "discovered_at": discover.datetime.now(discover.UTC).isoformat(),
            "ttl_days": 7,
        },
    }))

    mapping = {
        "policyAssignments": EMPTY,
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "policyExemptions": EMPTY,
    }
    monkeypatch.setattr(discover, "_default_get_subscription", lambda: "s")
    monkeypatch.setattr(discover, "_default_check_auth", lambda: None)
    monkeypatch.setattr(discover, "_default_az_rest", _router(mapping))

    rc = discover.main(["--project", "p", "--out", str(out), "--refresh"])
    captured = capsys.readouterr()
    status = json.loads(captured.out.splitlines()[0])
    assert rc == 0
    assert status["cache_hit"] is False
    assert status["assignment_total"] == 0

    # Fresh envelope includes schema_version.
    fresh = json.loads(out.read_text())
    assert fresh["schema_version"] == "governance-constraints-v1"
    assert fresh["project"] == "p"


@pytest.mark.parametrize("change", ["unchanged", "project", "subscription", "metadata-subscription", "default-subscription", "filter", "refresh", "legacy-options"])
def test_r1_cache_identity(tmp_path: Path, capsys: Any, monkeypatch: Any, change: str) -> None:
    out = tmp_path / "constraints.json"
    cached = discover.discover("s", project="p", az_rest=_router({}))
    if change == "legacy-options":
        cached.pop("discovery_options", None)
    if change == "metadata-subscription":
        cached["discovery_metadata"]["scope"]["subscription_id"] = "other"
    out.write_text(json.dumps(cached))
    monkeypatch.setattr(discover, "_default_get_subscription", lambda: "other" if change == "default-subscription" else "s")
    monkeypatch.setattr(discover, "_default_check_auth", lambda: None)
    monkeypatch.setattr(discover, "_default_az_rest", _router({}))
    args = ["--out", str(out), "--project", "other" if change == "project" else "p"]
    if change != "default-subscription":
        args += ["--subscription", "other" if change == "subscription" else "s"]
    if change == "filter":
        args += ["--exclude-defender-auto"]
    if change == "refresh":
        args += ["--refresh"]
    assert discover.main(args) == 0
    status = json.loads(capsys.readouterr().out.splitlines()[0])
    assert status["cache_hit"] is (change == "unchanged")


@pytest.mark.parametrize("metadata", [
    None,
    {},
    {"discovery_status": "COMPLETE", "discovered_at": "2020-01-01T00:00:00Z", "ttl_days": 7},
    {"discovery_status": "COMPLETE", "discovered_at": "2999-01-01T00:00:00Z", "ttl_days": 7},
    {"discovery_status": "COMPLETE", "discovered_at": "invalid", "ttl_days": 7},
    {"discovery_status": "COMPLETE", "discovered_at": "2026-09-10T00:00:00", "ttl_days": 7},
])
def test_cli_stale_or_invalid_cache_runs_discovery(tmp_path, capsys, monkeypatch, metadata):
    out = tmp_path / "04-governance-constraints.json"
    out.write_text(json.dumps({"discovery_status": "COMPLETE", "findings": [], "discovery_metadata": metadata}))
    mapping = {
        "policyAssignments": EMPTY,
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "policyExemptions": EMPTY,
    }
    monkeypatch.setattr(discover, "_default_get_subscription", lambda: "s")
    monkeypatch.setattr(discover, "_default_check_auth", lambda: None)
    monkeypatch.setattr(discover, "_default_az_rest", _router(mapping))
    assert discover.main(["--project", "p", "--out", str(out)]) == 0
    status = json.loads(capsys.readouterr().out.splitlines()[0])
    assert status["cache_hit"] is False
    assert discover._cache_is_fresh(json.loads(out.read_text()))


@pytest.mark.parametrize("ttl", [None, 0, -1, True, "7", 1.5])
def test_cache_rejects_invalid_ttl(ttl):
    cached = {"discovery_metadata": {
        "discovery_status": "COMPLETE",
        "discovered_at": discover.datetime.now(discover.timezone.utc).isoformat(),
        "ttl_days": ttl,
    }}
    assert not discover._cache_is_fresh(cached)


@pytest.mark.parametrize("discovered_at,expected", [
    ("2026-09-10T00:00:00Z", True),
    ("2026-09-03T00:00:00Z", True),
    ("2026-09-02T23:59:59Z", False),
    ("2026-09-10T00:00:01Z", False),
])
def test_cache_freshness_boundaries(discovered_at, expected):
    cached = {"discovery_metadata": {
        "discovery_status": "COMPLETE", "discovered_at": discovered_at, "ttl_days": 7,
    }}
    now = discover.datetime.fromisoformat("2026-09-10T00:00:00+00:00")
    assert discover._cache_is_fresh(cached, now=now) is expected


def test_status_line_is_valid_json_and_first(tmp_path, capsys, monkeypatch):
    out = tmp_path / "04-governance-constraints.json"
    mapping = {
        "policyAssignments": EMPTY,
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "policyExemptions": EMPTY,
    }
    monkeypatch.setattr(discover, "_default_get_subscription", lambda: "s")
    monkeypatch.setattr(discover, "_default_check_auth", lambda: None)
    monkeypatch.setattr(discover, "_default_az_rest", _router(mapping))

    rc = discover.main(["--project", "p", "--out", str(out)])
    captured = capsys.readouterr()
    lines = captured.out.splitlines()
    assert rc == 0
    # First line must parse as JSON with a `status` field.
    parsed = json.loads(lines[0])
    assert parsed["status"] in {"COMPLETE", "PARTIAL", "FAILED"}
    # No JSON envelopes or raw REST payloads in stdout.
    joined = "\n".join(lines[1:])
    assert not re.search(r'"policyAssignments"', joined)


# --------------------------------------------------------------------------- #
# Perf-optimization tests (parallel fetch + skip tenant-wide list)            #
# --------------------------------------------------------------------------- #


def test_skips_tenant_wide_definition_list_when_no_tenant_refs():
    """When every assignment references sub-scope definitions, discover.py
    must NOT issue a tenant-wide `policyDefinitions` list call.
    """
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/local",
        "name": "local",
        "properties": {
            "displayName": "Local",
            "policyDefinitionId": "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions/local-deny",
            "scope": "/subscriptions/s",
        },
    }
    definition = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions/local-deny",
        "name": "local-deny",
        "properties": {
            "displayName": "Local deny",
            "metadata": {"category": "Storage"},
            "policyRule": {
                "if": {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                "then": {"effect": "Deny"},
            },
        },
    }
    calls: list[str] = []

    def spy(url: str) -> dict[str, Any]:
        calls.append(url)
        if "policyAssignments" in url:
            return {"value": [assignment]}
        if "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions" in url:
            return {"value": [definition]}
        if "/subscriptions/s/providers/Microsoft.Authorization/policySetDefinitions" in url:
            return EMPTY
        if "policyExemptions" in url:
            return EMPTY
        return EMPTY

    env = discover.discover("s", project="p", az_rest=spy)
    assert len(env["findings"]) == 1
    # Zero calls against the tenant-wide built-in list — that's the win.
    tenant_list_calls = [
        u for u in calls
        if "/providers/Microsoft.Authorization/policyDefinitions?" in u
        and "/subscriptions/" not in u
    ]
    assert tenant_list_calls == [], f"unexpected tenant-wide list calls: {tenant_list_calls}"


def test_fetches_only_referenced_tenant_definitions():
    """Two assignments referencing two distinct tenant-built-in definitions
    must trigger exactly two individual GETs — not a list scan.
    """
    def _assignment(suffix: str, ref: str) -> dict[str, Any]:
        return {
            "id": f"/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/{suffix}",
            "name": suffix,
            "properties": {
                "displayName": suffix,
                "policyDefinitionId": ref,
                "scope": "/subscriptions/s",
            },
        }

    def _definition(name: str) -> dict[str, Any]:
        return {
            "id": f"/providers/Microsoft.Authorization/policyDefinitions/{name}",
            "name": name,
            "properties": {
                "displayName": name,
                "metadata": {"category": "Security"},
                "policyRule": {
                    "if": {"field": "type", "equals": "Microsoft.KeyVault/vaults"},
                    "then": {"effect": "Deny"},
                },
            },
        }

    refs = [
        "/providers/Microsoft.Authorization/policyDefinitions/require-kv-purge",
        "/providers/Microsoft.Authorization/policyDefinitions/require-kv-rbac",
    ]
    calls: list[str] = []

    def spy(url: str) -> dict[str, Any]:
        calls.append(url)
        if "policyAssignments" in url:
            return {"value": [_assignment("a1", refs[0]), _assignment("a2", refs[1])]}
        for ref in refs:
            if ref in url:
                return _definition(ref.rsplit("/", 1)[-1])
        return EMPTY

    env = discover.discover("s", project="p", az_rest=spy)
    assert len(env["findings"]) == 2
    individual_gets = [
        u for u in calls
        if any(ref in u for ref in refs)
    ]
    assert len(individual_gets) == 2, f"expected 2 individual GETs, got {individual_gets}"


# --------------------------------------------------------------------------- #
# Fix A — empty string not None for unresolved property paths                 #
# --------------------------------------------------------------------------- #


def test_no_resource_types_returns_empty_string_paths():
    """When a definition has no resource types, property paths are "" not None."""
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/notype",
        "name": "notype",
        "properties": {
            "displayName": "No-Type Policy",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/notype",
            "scope": "/subscriptions/s",
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/notype",
        "name": "notype",
        "properties": {
            "displayName": "No-type deny",
            "metadata": {"category": "General"},
            "policyRule": {
                "if": {"field": "name", "equals": "bad-resource"},
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    assert len(env["findings"]) == 1
    f = env["findings"][0]
    assert f["azurePropertyPath"] == ""
    assert f["bicepPropertyPath"] == ""


# --------------------------------------------------------------------------- #
# Fix E — policies alias, tags_required, allowed_locations                    #
# --------------------------------------------------------------------------- #


def test_policies_is_same_reference_as_findings():
    env = discover.discover(
        "00000000-0000-0000-0000-000000000000",
        project="alias-test",
        az_rest=_router({}),
    )
    assert env["policies"] is env["findings"]


def test_tags_required_populated_for_tag_policy():
    """Tag-enforcement findings should surface in tags_required[] with actual tag keys."""
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/tags",
        "name": "tags",
        "properties": {
            "displayName": "Tag Enforcement",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/req-env-tag",
            "scope": "/subscriptions/s",
            "parameters": {"tagName": {"value": "Environment"}},
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/req-env-tag",
        "name": "req-env-tag",
        "properties": {
            "displayName": "Require tag Environment",
            "metadata": {"category": "Tags"},
            "policyRule": {
                "if": {"field": "tags['Environment']", "exists": "false"},
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    assert len(env["tags_required"]) == 1
    assert env["tags_required"][0]["name"] == "Environment"
    assert "source_assignment" in env["tags_required"][0]


def test_tags_required_unresolved_when_no_params():
    """Tag policy without assignment params should resolve keys from policyRule.

    Regression: previously surfaced as `[unresolved: ...]` when the deny policy
    hard-coded tag keys in `policyRule.if.allOf[*].anyOf[*].field` rather than
    in `assignment_parameters.tagName*`. That caused downstream agents to fall
    back to sibling Modify-policy keys, producing transcription drift
    (e.g. `tech-contact` vs `technical-contact`). discover.py now walks the
    rule body and extracts hard-coded tag keys.
    """
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/tags2",
        "name": "tags2",
        "properties": {
            "displayName": "Tag Enforcement No Params",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/req-tag-nop",
            "scope": "/subscriptions/s",
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/req-tag-nop",
        "name": "req-tag-nop",
        "properties": {
            "displayName": "Require tag Owner",
            "metadata": {"category": "Tags"},
            "policyRule": {
                "if": {"field": "tags['Owner']", "exists": "false"},
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    assert len(env["tags_required"]) == 1
    assert env["tags_required"][0]["name"] == "Owner"
    finding = next(f for f in env["findings"] if (f.get("category") or "").lower() == "tags")
    assert finding.get("extracted_tag_keys") == ["Owner"]


def test_allowed_locations_from_assignment_params():
    """allowed_locations should extract from assignment parameters."""
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/loc",
        "name": "loc",
        "properties": {
            "displayName": "Allowed Locations",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/loc-deny",
            "scope": "/subscriptions/s",
            "parameters": {"listOfAllowedLocations": {"value": ["swedencentral", "westeurope"]}},
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/loc-deny",
        "name": "loc-deny",
        "properties": {
            "displayName": "Allowed Locations",
            "metadata": {"category": "General"},
            "policyRule": {
                "if": {
                    "allOf": [
                        {"field": "location", "notIn": "[parameters('listOfAllowedLocations')]"},
                        {"field": "location", "notEquals": "global"},
                    ]
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
    }
    env = discover.discover("s", project="p", az_rest=_router(mapping))
    assert "swedencentral" in env["allowed_locations"]
    assert "westeurope" in env["allowed_locations"]


def test_allowed_locations_empty_when_no_location_policy():
    env = discover.discover(
        "00000000-0000-0000-0000-000000000000",
        project="no-loc",
        az_rest=_router({}),
    )
    assert env["allowed_locations"] == []


# --------------------------------------------------------------------------- #
# Fix C — preview.md emission                                                 #
# --------------------------------------------------------------------------- #


def test_preview_md_emitted_with_expected_h2s(tmp_path, capsys, monkeypatch):
    """main() should write a .preview.md sibling with the template H2 structure."""
    out = tmp_path / "04-governance-constraints.json"
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/tls",
        "name": "tls",
        "properties": {
            "displayName": "TLS Policy",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/tls",
            "scope": "/subscriptions/s",
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/tls",
        "name": "tls",
        "properties": {
            "displayName": "Require TLS 1.2",
            "metadata": {"category": "Security"},
            "policyRule": {
                "if": {
                    "allOf": [
                        {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                        {"field": "Microsoft.Storage/storageAccounts/minimumTlsVersion", "notEquals": "TLS1_2"},
                    ]
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "policyExemptions": EMPTY,
    }
    monkeypatch.setattr(discover, "_default_get_subscription", lambda: "s")
    monkeypatch.setattr(discover, "_default_check_auth", lambda: None)
    monkeypatch.setattr(discover, "_default_az_rest", _router(mapping))

    rc = discover.main(["--project", "preview-test", "--out", str(out), "--refresh"])
    assert rc == 0

    preview = tmp_path / "04-governance-constraints.preview.md"
    assert preview.exists(), "preview.md was not created"
    content = preview.read_text()

    expected_h2s = [
        "## 🔍 Discovery Source",
        "## 📋 Azure Policy Compliance",
        "## 🔄 Plan Adaptations Based on Policies",
        "## 🚫 Deployment Blockers",
        "## 🏷️ Required Tags",
        "## 🔐 Security Policies",
        "## 💰 Cost Policies",
        "## 🌐 Network Policies",
        "## References",
    ]
    for h2 in expected_h2s:
        assert h2 in content, f"Missing H2: {h2}"


def test_preview_md_with_arch_maps_blockers_to_resources(tmp_path, capsys, monkeypatch):
    """When --arch is provided, preview.md includes policy→resource mapping."""
    out = tmp_path / "04-governance-constraints.json"

    # Write a minimal architecture assessment with ARM types
    arch = tmp_path / "02-architecture-assessment.md"
    arch.write_text(
        "# Architecture\n"
        "## Resources\n"
        "- Microsoft.Storage/storageAccounts\n"
        "- Microsoft.Sql/servers\n"
        "- vm-iis-01 (B2s)\n"
    )

    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/deny-pub",
        "name": "deny-pub",
        "properties": {
            "displayName": "Deny Public Storage",
            "policyDefinitionId": "/providers/Microsoft.Authorization/policyDefinitions/deny-pub",
            "scope": "/subscriptions/s",
        },
    }
    definition = {
        "id": "/providers/Microsoft.Authorization/policyDefinitions/deny-pub",
        "name": "deny-pub",
        "properties": {
            "displayName": "Deny public blob access",
            "metadata": {"category": "Storage"},
            "policyRule": {
                "if": {
                    "allOf": [
                        {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                        {"field": "Microsoft.Storage/storageAccounts/allowBlobPublicAccess", "equals": True},
                    ]
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    mapping = {
        "policyAssignments": {"value": [assignment]},
        "/subscriptions/s/providers/Microsoft.Authorization/policyDefinitions": {
            "value": [definition]
        },
        "/providers/Microsoft.Authorization/policyDefinitions": EMPTY,
        "policyExemptions": EMPTY,
    }
    monkeypatch.setattr(discover, "_default_get_subscription", lambda: "s")
    monkeypatch.setattr(discover, "_default_check_auth", lambda: None)
    monkeypatch.setattr(discover, "_default_az_rest", _router(mapping))

    rc = discover.main([
        "--project", "arch-test",
        "--out", str(out),
        "--refresh",
        "--arch", str(arch),
    ])
    assert rc == 0

    preview = tmp_path / "04-governance-constraints.preview.md"
    assert preview.exists()
    content = preview.read_text()

    # Should have the Architectural Changes section with the resource mapping
    assert "### Architectural Changes" in content
    assert "storageAccounts" in content
    assert "Deny public blob access" in content
    # Should still have the standard H2s
    assert "## 🚫 Deployment Blockers" in content


def test_extract_arch_resources_parses_arm_types(tmp_path):
    """_extract_arch_resources should find ARM types and resource names."""
    arch = tmp_path / "arch.md"
    arch.write_text(
        "## Resources\n"
        "- Microsoft.Compute/virtualMachines\n"
        "- Microsoft.Storage/storageAccounts\n"
        "- vm-iis-01 is a B2s VM\n"
        "- sql-prod-01 is the database\n"
    )
    resources = discover._extract_arch_resources(arch)
    arm_types = [r["arm_type"] for r in resources if r["arm_type"]]
    names = [r["name"] for r in resources]
    assert "Microsoft.Compute/virtualMachines" in arm_types
    assert "Microsoft.Storage/storageAccounts" in arm_types
    assert "vm-iis-01" in names
    assert "sql-prod-01" in names


def test_extract_arch_resources_returns_empty_for_missing_file(tmp_path):
    """_extract_arch_resources should return [] when file doesn't exist."""
    resources = discover._extract_arch_resources(tmp_path / "nonexistent.md")
    assert resources == []


# --------------------------------------------------------------------------- #
# Issue #848 — caller-identity requestContext rules & ancestor-MG HTTP 403s   #
# --------------------------------------------------------------------------- #


def test_pure_request_context_identity_deny_classifies_as_caller_identity():
    policy_id = "/providers/Microsoft.Authorization/policyDefinitions/mfa-write"
    assignment = {
        "id": "/providers/Microsoft.Management/managementGroups/tenant-root/providers/Microsoft.Authorization/policyAssignments/mfa-write",
        "properties": {
            "displayName": "Multi Factor Authentication Enforcement - Write",
            "policyDefinitionId": policy_id,
            "scope": "/providers/Microsoft.Management/managementGroups/tenant-root",
            "parameters": {"effect": {"value": "Deny"}},
        },
    }
    definition = {
        "id": policy_id,
        "properties": {
            "displayName": "Users must authenticate with multi-factor authentication to create or update resources",
            "metadata": {"category": "General"},
            "parameters": {"effect": {"defaultValue": "Audit"}},
            "policyRule": {
                "if": {
                    "allOf": [
                        {"value": "[contains(requestContext().identity, 'idtyp')]", "equals": True},
                        {"value": "[requestContext().identity.idtyp]", "equals": "user"},
                        {
                            "value": "mfa",
                            "notIn": "[split(tryGet(requestContext().identity, 'http://schemas.microsoft.com/claims/authnmethodsreferences'), ',')]",
                        },
                        {"value": "p1", "notIn": "[split(requestContext().identity.acrs, ',')]"},
                    ]
                },
                "then": {"effect": "[parameters('effect')]"},
            },
        },
    }
    env = discover.discover(
        "s",
        project="p",
        az_rest=_router({"policyAssignments": {"value": [assignment]}, policy_id + "?": definition}),
    )
    assert env["discovery_status"] == "COMPLETE"
    assert env["unresolved_scopes"] == []
    assert env["discovery_summary"]["blocker_count"] == 0
    assert env["discovery_summary"]["caller_identity_count"] == 1
    finding = env["findings"][0]
    assert finding["classification"] == "caller-identity"
    assert finding["identity_only"] is True


def test_mixed_request_context_and_resource_predicates_stay_blocker():
    policy_id = "/providers/Microsoft.Authorization/policyDefinitions/pim-only-roles"
    assignment = {
        "id": "/subscriptions/s/providers/Microsoft.Authorization/policyAssignments/pim-only",
        "properties": {"scope": "/subscriptions/s", "policyDefinitionId": policy_id},
    }
    definition = {
        "id": policy_id,
        "properties": {
            "displayName": "Restrict role assignments to PIM",
            "policyRule": {
                "if": {
                    "allOf": [
                        {"field": "type", "equals": "Microsoft.Authorization/roleAssignments"},
                        {"value": "[requestContext().identity.idtyp]", "equals": "user"},
                    ]
                },
                "then": {"effect": "Deny"},
            },
        },
    }
    env = discover.discover(
        "s",
        project="p",
        az_rest=_router({"policyAssignments": {"value": [assignment]}, policy_id + "?": definition}),
    )
    assert env["discovery_summary"]["blocker_count"] == 1
    assert env["discovery_summary"]["caller_identity_count"] == 0
    assert env["findings"][0]["classification"] == "blocker"
    assert "identity_only" not in env["findings"][0]


def test_ancestor_mg_definition_403_records_structured_scope_reason():
    custom_id = (
        "/providers/Microsoft.Management/managementGroups/tenant-root"
        "/providers/Microsoft.Authorization/policyDefinitions/root-custom"
    )
    assignment = {
        "id": "/providers/Microsoft.Management/managementGroups/tenant-root/providers/Microsoft.Authorization/policyAssignments/root-asg",
        "properties": {
            "displayName": "Root Custom Policy",
            "policyDefinitionId": custom_id,
            "scope": "/providers/Microsoft.Management/managementGroups/tenant-root",
        },
    }

    def fake(url: str) -> dict[str, Any]:
        if custom_id in url:
            raise discover.ArmHttpError(url, 403, "Forbidden", "AuthorizationFailed")
        if "policyAssignments" in url:
            return {"value": [assignment]}
        return EMPTY

    env = discover.discover("s", project="p", az_rest=fake)
    assert env["discovery_status"] == "PARTIAL"
    expected = [
        {
            "reason": "ancestor_scope_forbidden",
            "scope": "/providers/Microsoft.Management/managementGroups/tenant-root",
            "management_group": "tenant-root",
            "surface": "policyDefinitions",
            "resource_id": custom_id,
            "http_status": 403,
        }
    ]
    assert env["unresolved_scopes"] == expected
    assert env["discovery_metadata"]["unresolved_scopes"] == expected


def test_hydrated_assignment_stub_preserves_raw_list_for_self_check():
    root_scope = "/providers/Microsoft.Management/managementGroups/tenant-root"
    stub_asg_id = f"{root_scope}/providers/Microsoft.Authorization/policyAssignments/root-stub"
    policy_id = "/providers/Microsoft.Authorization/policyDefinitions/deny-classic"
    stub_asg = {"id": stub_asg_id, "name": "root-stub", "properties": {"scope": root_scope}}
    full_asg = {
        "id": stub_asg_id,
        "name": "root-stub",
        "properties": {
            "displayName": "Deny Classic Compute",
            "policyDefinitionId": policy_id,
            "scope": root_scope,
        },
    }
    defn = {
        "id": policy_id,
        "properties": {
            "displayName": "Deny Classic Compute",
            "policyRule": {
                "if": {"field": "type", "equals": "Microsoft.ClassicCompute/virtualMachines"},
                "then": {"effect": "Deny"},
            },
        },
    }

    def fake(url: str) -> dict[str, Any]:
        if stub_asg_id in url:
            return full_asg
        if policy_id in url:
            return defn
        if "policyAssignments?" in url:
            return {"value": [stub_asg]}
        return EMPTY

    env = discover.discover("s", project="p", az_rest=fake, retain_rule_evidence=True)
    assert env["discovery_status"] == "COMPLETE"
    assert env["unresolved_scopes"] == []
    assert "unresolved_scopes" not in env["discovery_metadata"]
    assert env["discovery_summary"]["blocker_count"] == 1
    assert env["findings"][0]["policy_id"] == policy_id
    assert discover.rule_evidence_errors(env) == []


def test_discover_resource_group_collects_rg_assignments_and_exemptions(tmp_path, monkeypatch):
    sub = "11111111-1111-1111-1111-111111111111"
    rg = "rg-existing-target"
    rg_scope = f"/subscriptions/{sub}/resourceGroups/{rg}"
    policy_id = f"/subscriptions/{sub}/providers/Microsoft.Authorization/policyDefinitions/rg-deny"
    rg_asg_id = f"{rg_scope}/providers/Microsoft.Authorization/policyAssignments/rg-direct-deny"
    defn = {
        "id": policy_id,
        "name": "rg-deny",
        "properties": {
            "displayName": "RG Direct Deny",
            "policyType": "Custom",
            "metadata": {"category": "General"},
            "parameters": {},
            "policyRule": {
                "if": {"field": "type", "equals": "Microsoft.Storage/storageAccounts"},
                "then": {"effect": "Deny"},
            },
        },
    }
    rg_asg = {
        "id": rg_asg_id,
        "name": "rg-direct-deny",
        "properties": {
            "displayName": "RG Direct Deny Assignment",
            "scope": rg_scope,
            "policyDefinitionId": policy_id,
            "enforcementMode": "Default",
            "parameters": {},
        },
    }
    rg_exemption = {
        "id": f"{rg_scope}/providers/Microsoft.Authorization/policyExemptions/rg-waiver",
        "name": "rg-waiver",
        "properties": {
            "policyAssignmentId": rg_asg_id,
            "exemptionCategory": "Waiver",
            "expiresOn": "2099-01-01T00:00:00Z",
        },
    }

    def fake(url: str):
        if f"/resourceGroups/{rg}/providers/Microsoft.Authorization/policyAssignments?" in url:
            return {"value": [rg_asg]}
        if f"/resourceGroups/{rg}/providers/Microsoft.Authorization/policyExemptions?" in url:
            return {"value": [rg_exemption]}
        if "/policyDefinitions?" in url:
            return {"value": [defn]}
        return EMPTY

    env = discover.discover(sub, project="p", az_rest=fake, resource_group=rg)
    assert env["discovery_status"] == "COMPLETE"
    assert env["discovery_metadata"]["scope"]["resource_group"] == rg
    assert env["discovery_metadata"]["scope"]["resource_group_exists"] is True
    assert env["discovery_summary"]["resource_group_scope_count"] == 1
    assert env["discovery_summary"]["exempted_count"] == 1
    assert env["findings"][0]["exemption"]["id"].endswith("/rg-waiver")
    assert env["findings"][0]["exemption"]["exemptionCategory"] == "Waiver"

    out = tmp_path / "04-governance-constraints.json"
    out.write_text(json.dumps(env), encoding="utf-8")
    assert discover.main(["--project", "p", "--subscription", sub, "--resource-group", rg, "--out", str(out), "--validate-only"]) == 0
    assert discover.main(["--project", "p", "--subscription", sub, "--resource-group", "rg-other", "--out", str(out), "--validate-only"]) == 1
    # Omitting --resource-group must NOT accept an RG-scoped snapshot (RG-only exemptions cannot apply subscription-wide)
    assert discover.main(["--project", "p", "--subscription", sub, "--out", str(out), "--validate-only"]) == 1


def test_default_az_rest_preserves_404_for_resource_group_urls(monkeypatch):
    import io
    import urllib.error

    monkeypatch.setattr(discover, "_get_arm_token", lambda: "fake-token")

    def fake_urlopen(req, timeout=60):
        raise urllib.error.HTTPError(req.full_url, 404, "Not Found", hdrs=None, fp=io.BytesIO(b"ResourceGroupNotFound"))

    monkeypatch.setattr(discover.urllib.request, "urlopen", fake_urlopen)
    rg_url = f"{discover.ARM}/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-missing/providers/Microsoft.Authorization/policyAssignments?$filter=atScope()&api-version={discover.API_ASSIGNMENTS}"
    with pytest.raises(discover.ArmHttpError) as exc_info:
        discover._default_az_rest(rg_url)
    assert exc_info.value.status_code == 404

    def_url = f"{discover.ARM}/providers/Microsoft.Authorization/policyDefinitions/missing-def?api-version={discover.API_DEFINITIONS}"
    assert discover._default_az_rest(def_url) == {}


def test_discover_resource_group_404_falls_back_to_subscription_and_bypasses_sub_only_cache(tmp_path, monkeypatch):
    sub = "11111111-1111-1111-1111-111111111111"
    rg = "rg-not-yet-created"

    def fake(url: str):
        # ARM serves assignment lists under a missing RG; only the RG GET 404s.
        if f"/resourceGroups/{rg}?" in url:
            raise discover.ArmHttpError(url, 404, "Not Found", "ResourceGroupNotFound")
        return EMPTY

    env = discover.discover(sub, project="p", az_rest=fake, resource_group=rg)
    assert env["discovery_status"] == "COMPLETE"
    assert env["discovery_metadata"]["scope"]["resource_group"] == rg
    assert env["discovery_metadata"]["scope"]["resource_group_exists"] is False
    assert env["discovery_summary"]["resource_group_scope_count"] == 0
    planned = tmp_path / "planned.json"
    planned.write_text(json.dumps(env), encoding="utf-8")
    # Revalidating without the planned RG must not force a rewrite of a review-bound snapshot
    assert discover.main(["--project", "p", "--subscription", sub, "--out", str(planned), "--validate-only"]) == 0

    # A subscription-only cache must NOT satisfy a --resource-group run
    sub_only = discover.discover(sub, project="p", az_rest=lambda _url: EMPTY)
    out = tmp_path / "04-governance-constraints.json"
    out.write_text(json.dumps(sub_only), encoding="utf-8")
    monkeypatch.setattr(discover, "_default_check_auth", lambda: None)
    monkeypatch.setattr(discover, "_default_az_rest", fake)
    rc = discover.main(["--project", "p", "--subscription", sub, "--resource-group", rg, "--out", str(out)])
    assert rc == 0
    refreshed = json.loads(out.read_text(encoding="utf-8"))
    assert refreshed["discovery_metadata"]["scope"]["resource_group"] == rg
    assert refreshed["discovery_metadata"]["scope"]["resource_group_exists"] is False


def test_discover_resource_group_403_marks_partial():
    sub = "11111111-1111-1111-1111-111111111111"
    rg = "rg-forbidden"

    def fake(url: str):
        if f"/resourceGroups/{rg}/" in url:
            raise discover.ArmHttpError(url, 403, "Forbidden", "AuthorizationFailed on resource group")
        return EMPTY

    env = discover.discover(sub, project="p", az_rest=fake, resource_group=rg)
    assert env["discovery_status"] == "PARTIAL"
    assert any(item["reason"] == "resource_group_scope_forbidden" for item in env["unresolved_scopes"])

