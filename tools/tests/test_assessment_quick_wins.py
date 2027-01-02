"""Focused unit tests for 5-pillar WAF quick-win derivation and Action Register quick_win rendering."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_module(name: str, rel_path: str):
    spec = importlib.util.spec_from_file_location(name, REPO_ROOT / rel_path)
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


collector = _load_module("collect_assessment_evidence", "tools/scripts/collect-assessment-evidence.py")
renderer = _load_module("render_assessment_action_register", "tools/scripts/render-assessment-action-register.py")


def _rules_by_id(doc: dict) -> dict[str, dict]:
    return {r["rule_id"]: r for r in doc["rules"]}


def test_derive_quick_wins_all_five_pillars_and_guardrails():
    sub = "/subscriptions/00000000-0000-0000-0000-000000000001"
    rg_prod = f"{sub}/resourcegroups/rg-prod"
    rg_locked = f"{sub}/resourcegroups/rg-locked"

    inventories = [
        {
            "scope": sub,
            "complete": True,
            "resources": [
                {"id": f"{rg_prod}/providers/microsoft.keyvault/vaults/kv-open", "type": "microsoft.keyvault/vaults", "hasOwnerTag": False, "hasEnvTag": False, "hasCostCenterTag": False},
                {"id": f"{rg_locked}/providers/microsoft.storage/storageaccounts/stlocked", "type": "microsoft.storage/storageaccounts", "hasOwnerTag": True, "hasEnvTag": False, "hasCostCenterTag": False},
            ],
        }
    ]
    topology_obs = [
        {
            "scope": sub,
            "error": None,
            "subnets": [
                {"vnetId": f"{rg_prod}/providers/microsoft.network/virtualnetworks/vnet1", "subnetName": "snet-app", "nsgId": ""},
                {"vnetId": f"{rg_prod}/providers/microsoft.network/virtualnetworks/vnet1", "subnetName": "GatewaySubnet", "nsgId": ""},
            ],
            "nsg_rules": [
                # NSG 1: higher-priority Deny blocks port 22, so port 22 is NOT exposed
                {"nsgId": f"{rg_prod}/providers/microsoft.network/networksecuritygroups/nsg-safe", "direction": "Inbound", "access": "Deny", "sourcePrefix": "*", "destPort": "22", "priority": 100},
                {"nsgId": f"{rg_prod}/providers/microsoft.network/networksecuritygroups/nsg-safe", "direction": "Inbound", "access": "Allow", "sourcePrefix": "Internet", "destPort": "20-25", "priority": 200},
                # NSG 2: Allow range 3380-3395 exposes 3389
                {"nsgId": f"{rg_prod}/providers/microsoft.network/networksecuritygroups/nsg-open", "direction": "Inbound", "access": "Allow", "sourcePrefix": "0.0.0.0/0", "destPort": "3380-3395", "priority": 150},
            ],
        }
    ]
    config_obs = [
        {
            "scope": sub,
            "error": None,
            "items": [
                # App Service with null siteConfig must NOT trigger TLS or alwaysOn false positives
                {"id": f"{rg_prod}/providers/microsoft.web/sites/app-null", "type": "microsoft.web/sites", "publicNetworkAccess": "Enabled", "minTlsVersion": None, "alwaysOn": None, "httpsOnly": True, "identityType": "SystemAssigned"},
                # App Service with explicit bad TLS, alwaysOn=False, EOL runtime, no MI
                {"id": f"{rg_prod}/providers/microsoft.web/sites/app-legacy", "type": "microsoft.web/sites", "publicNetworkAccess": "Enabled", "minTlsVersion": "1.0", "alwaysOn": False, "httpsOnly": False, "ftpsState": "AllAllowed", "linuxFxVersion": "NODE|16-lts", "identityType": ""},
                # Key Vault with legacy Access Policies, no purge protection, open ACL
                {"id": f"{rg_prod}/providers/microsoft.keyvault/vaults/kv-open", "type": "microsoft.keyvault/vaults", "kvRbac": False, "kvPurgeProtection": False, "kvNetworkDefaultAction": "Allow"},
                # Storage with shared key + public blob
                {"id": f"{rg_locked}/providers/microsoft.storage/storageaccounts/stlocked", "type": "microsoft.storage/storageaccounts", "storageAllowSharedKey": True, "storageAllowBlobPublic": True, "storageMinTls": "TLS1_2", "storageHttpsOnly": True},
                # Cosmos with disableLocalAuth=False and TLS 1.1
                {"id": f"{rg_prod}/providers/microsoft.documentdb/databaseaccounts/cos1", "type": "microsoft.documentdb/databaseaccounts", "sbDisableLocalAuth": False, "cosmosMinTls": "Tls11"},
            ],
        }
    ]
    extended_obs = [
        {
            "scope": sub,
            "waf_compute_error": None,
            "waf_compute_items": [
                {"id": f"{rg_prod}/providers/microsoft.network/applicationgatewaywebapplicationfirewallpolicies/waf1", "type": "microsoft.network/applicationgatewaywebapplicationfirewallpolicies", "wafPolicyMode": "Detection", "wafPolicyState": "Enabled"},
                {"id": f"{rg_prod}/providers/microsoft.network/publicipaddresses/pip-basic", "type": "microsoft.network/publicipaddresses", "skuName": "Basic", "pipAttached": False},
                {"id": f"{rg_prod}/providers/microsoft.compute/disks/disk-unattached", "type": "microsoft.compute/disks", "diskState": "Unattached", "skuName": "Premium_LRS"},
                {"id": f"{rg_prod}/providers/microsoft.compute/disks/disk-hdd", "type": "microsoft.compute/disks", "diskState": "Attached", "skuName": "Standard_LRS"},
                {"id": f"{rg_prod}/providers/microsoft.compute/virtualmachines/vm-legacy", "type": "microsoft.compute/virtualmachines", "vmSize": "Standard_D2_v2", "vmOsType": "Windows", "vmLicenseType": "", "vmPowerState": "PowerState/stopped"},
                {"id": f"{rg_prod}/providers/microsoft.network/networkinterfaces/nic-vm", "type": "microsoft.network/networkinterfaces", "nicAttachedVm": True, "nicAttachedPe": False, "nicHasPublicIp": True, "nicVmId": f"{rg_prod}/providers/microsoft.compute/virtualmachines/vm-legacy", "enableAcceleratedNetworking": False},
                {"id": f"{rg_prod}/providers/microsoft.web/serverfarms/asp-prod", "type": "microsoft.web/serverfarms", "skuTier": "PremiumV3", "aspNumberOfSites": 2},
            ],
            "defender_pricings": [
                {"id": f"{sub}/providers/microsoft.security/pricings/KeyVaults", "name": "KeyVaults", "pricingTier": "Free"},
            ],
            "defender_pricings_error": None,
            "locks": [
                # Inherited RG lock covers stlocked, while kv-open in rg-prod remains unlocked
                {"id": f"{rg_locked}/providers/microsoft.authorization/locks/lock-rg", "level": "CanNotDelete"},
            ],
            "locks_error": None,
            "budgets": [],
            "budgets_error": None,
        }
    ]
    operations_obs = [
        {
            "scope": sub,
            "error": None,
            "monitoring_resources": [
                {"id": f"{rg_prod}/providers/microsoft.insights/actiongroups/ag-webhook", "type": "microsoft.insights/actiongroups", "emailCount": 0, "armRoleCount": 0, "totalReceivers": 1},
                {"id": f"{rg_prod}/providers/microsoft.insights/actiongroups/ag-empty", "type": "microsoft.insights/actiongroups", "emailCount": 0, "armRoleCount": 0, "totalReceivers": 0},
                {"id": f"{rg_prod}/providers/microsoft.insights/components/appi-classic", "type": "microsoft.insights/components", "workspaceResourceId": ""},
            ],
            "diagnostic_settings": [
                {"resource_id": f"{rg_prod}/providers/microsoft.keyvault/vaults/kv-open", "settings": []},
            ],
        }
    ]
    recovery_obs = [
        {
            "scope": sub,
            "error": None,
            "items": [
                {"id": f"{rg_prod}/providers/microsoft.sql/servers/s1/databases/db1", "type": "microsoft.sql/servers/databases", "currentBackupStorageRedundancy": "Local"},
                {"id": f"{rg_prod}/providers/microsoft.recoveryservices/vaults/rsv1", "type": "microsoft.recoveryservices/vaults", "rsvSoftDelete": "Enabled", "rsvImmutability": "Unlocked"},
            ],
            "protected_items": [],
        }
    ]
    metrics_obs = [
        {
            "scope": sub,
            "errors": [],
            "items": [
                {
                    "resource_id": f"{rg_prod}/providers/microsoft.compute/virtualmachines/vm-idle",
                    "status": "ok",
                    "metrics": [{"name": "Percentage CPU", "sample_count": 168, "average": 2.1, "maximum": 12.0}],
                },
                {
                    # Only 20 samples (< 70% of 168h) must NOT trigger high/low util
                    "resource_id": f"{rg_prod}/providers/microsoft.compute/virtualmachines/vm-sparse",
                    "status": "ok",
                    "metrics": [{"name": "Percentage CPU", "sample_count": 20, "average": 92.0, "maximum": 99.0}],
                },
            ],
        }
    ]

    doc = collector.derive_quick_wins(
        collected_at="2026-12-14T12:00:00Z",
        inventories=inventories,
        topology_obs=topology_obs,
        config_obs=config_obs,
        extended_obs=extended_obs,
        advisor_obs=[{"scope": sub, "error": None, "items": []}],
        defender_obs=[{"scope": sub, "error": None, "items": []}],
        operations_obs=operations_obs,
        recovery_obs=recovery_obs,
        metrics_obs=metrics_obs,
        static_iac_summary={"signals": {"inline_key_access_pattern": True}, "signal_sources": {"inline_key_access_pattern": "infra/main.bicep"}, "bicep_files": ["infra/main.bicep"], "terraform_files": []},
        scope_request={"reporting": {}},
    )
    rules = _rules_by_id(doc)

    # Security
    assert rules["SE-WAF-PREVENTION"]["affected_count"] == 1
    assert rules["SE-WAF-PREVENTION"]["rollout_risk"] == "Requires client/traffic test"
    assert rules["SE-TLS-OUTDATED"]["affected_count"] == 2  # app-legacy + cos1 (NOT app-null!)
    assert f"{rg_prod}/providers/microsoft.web/sites/app-null" not in rules["SE-TLS-OUTDATED"]["sample_resource_ids"]
    assert rules["SE-NSG-OPEN-PORTS"]["sample_resource_ids"] == [f"{rg_prod}/providers/microsoft.network/networksecuritygroups/nsg-open"]
    assert rules["SE-SUBNET-NO-NSG"]["affected_count"] == 1  # GatewaySubnet exempted
    assert rules["SE-KV-PURGE-PROTECTION"]["rollout_risk"] == "Irreversible / Governance approval"
    assert rules["SE-IAC-INLINE-KEYS"]["affected_count"] == 1
    assert rules["SE-DEFENDER-FREE-TIER"]["affected_count"] == 1

    # Reliability
    # Inherited RG lock protects stlocked; only kv-open is unlocked
    assert rules["RE-MISSING-LOCKS"]["sample_resource_ids"] == [f"{rg_prod}/providers/microsoft.keyvault/vaults/kv-open"]
    assert rules["RE-APP-ALWAYSON"]["sample_resource_ids"] == [f"{rg_prod}/providers/microsoft.web/sites/app-legacy"]
    assert rules["RE-VM-UNPROTECTED-BACKUP"]["affected_count"] == 1  # VM only, not SQL DB
    assert rules["RE-SQL-BACKUP-LRS"]["affected_count"] == 1
    assert rules["RE-RSV-IMMUTABILITY"]["rollout_risk"] == "Irreversible / Governance approval"
    assert rules["RE-EOL-RUNTIME"]["affected_count"] == 1

    # Cost Optimization
    assert rules["CO-ORPHANED-RESOURCES"]["affected_count"] == 3  # pip-basic, disk-unattached, vm-legacy (stopped)
    assert rules["CO-HYBRID-BENEFIT"]["affected_count"] == 1
    assert rules["CO-MISSING-BUDGETS"]["affected_count"] == 1
    assert rules["CO-LOW-UTIL-CANDIDATES"]["affected_count"] == 1

    # Operational Excellence
    assert rules["OE-SERVICE-HEALTH-ALERTS"]["affected_count"] == 1
    # ag-webhook has totalReceivers=1 (even with 0 email/armRole), so only ag-empty is flagged
    assert rules["OE-EMPTY-ACTION-GROUPS"]["sample_resource_ids"] == [f"{rg_prod}/providers/microsoft.insights/actiongroups/ag-empty"]
    assert rules["OE-CLASSIC-APP-INSIGHTS"]["affected_count"] == 1
    assert rules["OE-MISSING-DIAGNOSTICS"]["affected_count"] == 1
    assert rules["OE-TAGGING-HYGIENE"]["affected_count"] == 1

    # Performance Efficiency
    assert rules["PE-MISSING-AUTOSCALE"]["affected_count"] == 1
    assert rules["PE-STANDARD-HDD-DISKS"]["affected_count"] == 1
    assert rules["PE-LEGACY-VM-SKU"]["affected_count"] == 1
    assert rules["PE-ACCELERATED-NETWORKING"]["affected_count"] == 1
    assert rules["PE-SUSTAINED-HIGH-UTIL"]["affected_count"] == 0  # sparse 20-sample VM ignored


def test_derive_quick_wins_suppresses_absence_when_capped_or_denied():
    sub = "/subscriptions/00000000-0000-0000-0000-000000000002"
    doc = collector.derive_quick_wins(
        collected_at="2026-12-14T12:00:00Z",
        inventories=[{"scope": sub, "complete": True, "resources": [{"id": f"{sub}/resourcegroups/rg1/providers/microsoft.keyvault/vaults/kv1", "type": "microsoft.keyvault/vaults"}]}],
        topology_obs=[{"scope": sub, "error": "mv_expand_truncated", "subnets": [], "nsg_rules": []}],
        config_obs=[{"scope": sub, "error": None, "items": []}],
        extended_obs=[{"scope": sub, "waf_compute_error": None, "waf_compute_items": [], "defender_pricings": [], "defender_pricings_error": "denied", "locks": [], "locks_error": "denied", "budgets": [], "budgets_error": "denied"}],
        advisor_obs=[{"scope": sub, "error": None, "items": []}],
        defender_obs=[{"scope": sub, "error": None, "items": []}],
        operations_obs=[{"scope": sub, "error": "diag_target_cap_exceeded", "monitoring_resources": [], "diagnostic_settings": [{"resource_id": f"{sub}/resourcegroups/rg1/providers/microsoft.keyvault/vaults/kv1", "settings": []}]}],
        recovery_obs=[{"scope": sub, "error": None, "items": [], "protected_items": []}],
        metrics_obs=[{"scope": sub, "errors": ["metric_target_cap_exceeded"], "items": []}],
        static_iac_summary=None,
        scope_request={"reporting": {}},
    )
    rules = _rules_by_id(doc)
    assert rules["OE-MISSING-DIAGNOSTICS"]["status"] == "unknown"
    assert rules["OE-MISSING-DIAGNOSTICS"]["affected_count"] == 0
    assert rules["RE-MISSING-LOCKS"]["status"] == "unknown"
    assert rules["CO-MISSING-BUDGETS"]["status"] == "unknown"
    assert rules["SE-DEFENDER-FREE-TIER"]["status"] == "unknown"
    assert rules["CO-LOW-UTIL-CANDIDATES"]["status"] == "unknown"


def test_action_register_renderer_quick_win_columns_and_empty_register(tmp_path):
    assert len(renderer.ACTION_HEADERS) == 19
    assert renderer.ACTION_HEADERS[-2:] == ("Quick Win", "Rollout Risk")

    payload = {
        "_scratch_root": str(tmp_path),
        "source_sha256": "a" * 64,
        "derived_sha256": "b" * 64,
        "register": {
            "project": "empty-test",
            "generated_at": "2026-12-14T12:00:00Z",
            "as_of": "2026-12-14T12:00:00Z",
            "source": "azure",
            "coverage": {"status": "assessed", "reason": "Complete"},
            "assumptions": ["Read-only snapshot"],
            "bases": [],
            "evidence_refs": [],
            "findings": [],
            "resources": [],
            "actions": [],
            "scenarios": [],
        },
        "derived": {
            "rounding_policy": "Half-even",
            "actions": [],
            "scenarios": [],
        },
    }
    raw_xlsx = renderer.workbook_bytes(payload)
    renderer.validate_workbook(raw_xlsx, payload)
    md = renderer.markdown(payload)
    assert "Quick Wins: 0" in md
    assert "| Quick Win | Rollout Risk |" in md


def test_action_register_renderer_populated_explicit_and_derived_quick_wins(tmp_path):
    payload = {
        "_scratch_root": str(tmp_path),
        "source_sha256": "c" * 64,
        "derived_sha256": "d" * 64,
        "register": {
            "project": "qw-populated",
            "generated_at": "2026-12-14T12:00:00Z",
            "as_of": "2026-12-14T12:00:00Z",
            "source": "azure",
            "coverage": {"status": "assessed", "reason": "Complete"},
            "assumptions": ["Read-only snapshot"],
            "bases": [],
            "evidence_refs": [],
            "findings": [],
            "resources": [],
            "actions": [
                {
                    "id": "ACT-001",
                    "category": "Security and access",
                    "task": "Switch WAF policy to Prevention after tuning",
                    "pillars": ["Security"],
                    "finding_ids": ["F-01"],
                    "resource_ids": [],
                    "priority": "High",
                    "priority_rationale": "Edge protection",
                    "impact": "High",
                    "impact_rationale": "Blocks OWASP attacks",
                    "effort": "Medium",
                    "effort_rationale": "Requires log review",
                    "dependencies": [],
                    "applicability": "unconditional",
                    "status": "Proposed - not started",
                    "quick_win": True,
                    "rollout_risk": "Requires client/traffic test",
                    "comments": "",
                    "notes": ["Review false positives first"],
                    "target_window": "Week 1",
                    "window_rationale": "Immediate tuning window",
                    "finance": {"kind": "no_recurring_change", "basis_id": "B1", "rationale": "Config only", "assumptions": ["No SKU change"], "confidence": "High", "ledger": []},
                },
                {
                    "id": "ACT-002",
                    "category": "Monitoring and operations",
                    "task": "Add Service Health activity log alert",
                    "pillars": ["Operational Excellence"],
                    "finding_ids": ["F-02"],
                    "resource_ids": [],
                    "priority": "Medium",
                    "priority_rationale": "Incident visibility",
                    "impact": "High",
                    "impact_rationale": "Proactive outage notice",
                    "effort": "Low",
                    "effort_rationale": "5-minute config",
                    "dependencies": [],
                    "applicability": "unconditional",
                    "status": "Proposed - not started",
                    "comments": "",
                    "notes": [],
                    "target_window": "Immediate",
                    "window_rationale": "Zero downtime",
                    "finance": {"kind": "no_recurring_change", "basis_id": "B1", "rationale": "Included", "assumptions": ["No cost"], "confidence": "High", "ledger": []},
                },
            ],
            "scenarios": [],
        },
        "derived": {
            "rounding_policy": "Half-even",
            "actions": [
                {"id": "ACT-001", "display_contribution": None, "monthly_contribution": None, "currency": "USD", "basis_id": "B1", "cost_inputs": []},
                {"id": "ACT-002", "display_contribution": None, "monthly_contribution": None, "currency": "USD", "basis_id": "B1", "cost_inputs": []},
            ],
            "scenarios": [],
        },
    }
    raw_xlsx = renderer.workbook_bytes(payload)
    renderer.validate_workbook(raw_xlsx, payload)
    md = renderer.markdown(payload)
    assert "Quick Wins: 2" in md
    assert "### Top Quick Wins" in md
    assert "ACT-001" in md and "Requires client/traffic test" in md
    assert "ACT-002" in md
    views = renderer.view_rows(payload)
    assert views[0][1][0][-2:] == ["Yes", "Requires client/traffic test"]
    assert views[0][1][1][-2:] == ["Yes", "Not specified"]


def _base_context_inputs(sub: str):
    rg = f"{sub}/resourcegroups/rg-workload"
    return {
        "collected_at": "2026-12-15T10:00:00Z",
        "inventories": [
            {
                "scope": sub,
                "complete": True,
                "resources": [
                    {"id": f"{rg}/providers/microsoft.keyvault/vaults/kv1", "type": "microsoft.keyvault/vaults"},
                    {"id": f"{rg}/providers/microsoft.compute/virtualmachines/vm1", "type": "microsoft.compute/virtualmachines"},
                ],
            }
        ],
        "topology_obs": [
            {
                "scope": sub,
                "error": None,
                "subnets": [],
                "nsg_rules": [
                    {"nsgId": f"{rg}/providers/microsoft.network/networksecuritygroups/nsg1", "direction": "Inbound", "access": "Allow", "sourcePrefix": "*", "destPort": "3389", "priority": 100},
                ],
            }
        ],
        "config_obs": [{"scope": sub, "error": None, "items": []}],
        "extended_obs": [
            {
                "scope": sub,
                "waf_compute_error": None,
                "waf_compute_items": [
                    {"id": f"{rg}/providers/microsoft.compute/disks/disk-orphan", "type": "microsoft.compute/disks", "diskState": "Unattached", "skuName": "Premium_LRS"},
                    {"id": f"{rg}/providers/microsoft.compute/virtualmachines/vm1", "type": "microsoft.compute/virtualmachines", "vmSize": "Standard_D2s_v5", "vmOsType": "Linux", "vmPowerState": "PowerState/running"},
                ],
                "defender_pricings": [],
                "defender_pricings_error": None,
                "locks": [],
                "locks_error": None,
                "budgets": [],
                "budgets_error": None,
            }
        ],
        "advisor_obs": [
            {
                "scope": sub,
                "error": None,
                "items": [
                    {"id": "adv-1", "targetResourceId": f"{rg}/providers/microsoft.compute/virtualmachines/vm1", "category": "Cost", "problem": "Buy Virtual Machine Reserved Instance to save money", "solution": "Purchase 1-year reservation", "annualSavingsAmount": 1200, "savingsCurrency": "USD"},
                    {"id": "adv-2", "targetResourceId": f"{rg}/providers/microsoft.compute/virtualmachines/vm1", "category": "Cost", "problem": "Consider Azure Savings Plan for compute", "annualSavingsAmount": 900, "savingsCurrency": "USD"},
                    {"id": "adv-3", "targetResourceId": f"{rg}/providers/microsoft.compute/virtualmachines/vm1", "category": "Cost", "problem": "Right-size or shutdown underutilized virtual machine", "annualSavingsAmount": 500, "savingsCurrency": "USD"},
                    {"id": "adv-4", "targetResourceId": f"{rg}/providers/microsoft.storage/storageaccounts/st1", "category": "Cost", "problem": "Optimize storage lifecycle tiering", "annualSavingsAmount": 150, "savingsCurrency": "USD"},
                ],
            }
        ],
        "defender_obs": [{"scope": sub, "error": None, "items": []}],
        "operations_obs": [{"scope": sub, "error": None, "monitoring_resources": [], "diagnostic_settings": []}],
        "recovery_obs": [
            {
                "scope": sub,
                "error": None,
                "items": [
                    {"id": f"{rg}/providers/microsoft.sql/servers/srv1/databases/db1", "type": "microsoft.sql/servers/databases", "currentBackupStorageRedundancy": "Local"},
                    {"id": f"{rg}/providers/microsoft.recoveryservices/vaults/rsv1", "type": "microsoft.recoveryservices/vaults", "rsvSoftDelete": "Enabled", "rsvImmutability": "Disabled"},
                ],
                "protected_items": [],
            }
        ],
        "metrics_obs": [{"scope": sub, "errors": [], "items": []}],
        "static_iac_summary": None,
    }


def test_workload_context_lab_poc_gates_locks_sql_lrs_and_commitments_but_keeps_security_and_waste():
    sub = "/subscriptions/00000000-0000-0000-0000-000000000010"
    inputs = _base_context_inputs(sub)
    doc = collector.derive_quick_wins(
        **inputs,
        scope_request={
            "reporting": {},
            "workload_context": {
                "environment_tier": "lab_poc",
                "lifecycle": "ephemeral",
                "expected_lifespan_months": 2,
            },
        },
    )
    rules = _rules_by_id(doc)
    assert doc["workload_context"]["environment_tier"] == "lab_poc"

    # Locks and SQL LRS are context-gated when evidence is complete
    assert rules["RE-MISSING-LOCKS"]["status"] == "not_applicable"
    assert rules["RE-MISSING-LOCKS"]["affected_count"] == 0
    assert rules["RE-MISSING-LOCKS"]["context_excluded_count"] == 1
    assert "lab_poc" in rules["RE-MISSING-LOCKS"]["context_reason"]

    assert rules["RE-SQL-BACKUP-LRS"]["status"] == "not_applicable"
    assert rules["RE-SQL-BACKUP-LRS"]["affected_count"] == 0
    assert rules["RE-SQL-BACKUP-LRS"]["context_excluded_count"] == 1
    assert "lab_poc" in rules["RE-SQL-BACKUP-LRS"]["context_reason"]

    # Other RE:09 rules are NOT auto-suppressed
    assert rules["RE-VM-UNPROTECTED-BACKUP"]["status"] == "observed"
    assert rules["RE-VM-UNPROTECTED-BACKUP"]["affected_count"] == 1
    assert rules["RE-RSV-IMMUTABILITY"]["status"] == "observed"
    assert rules["RE-RSV-IMMUTABILITY"]["affected_count"] == 1

    # Advisor commitments (2 items) excluded, right-size + unclassified (2 items) preserved
    assert rules["CO-ADVISOR-SAVINGS"]["status"] == "observed"
    assert rules["CO-ADVISOR-SAVINGS"]["context_excluded_count"] == 2
    assert rules["CO-ADVISOR-SAVINGS"]["affected_count"] == 2
    assert len(rules["CO-ADVISOR-SAVINGS"]["advisory_savings"]) == 2
    assert "commitment/reservation" in rules["CO-ADVISOR-SAVINGS"]["context_reason"]

    # Security baseline and orphan waste remain active in lab_poc
    assert rules["SE-NSG-OPEN-PORTS"]["status"] == "observed"
    assert rules["SE-NSG-OPEN-PORTS"]["affected_count"] == 1
    assert rules["CO-ORPHANED-RESOURCES"]["status"] == "observed"
    assert rules["CO-ORPHANED-RESOURCES"]["affected_count"] == 1


def test_workload_context_time_boxed_production_does_not_suppress_locks_or_sql_lrs():
    sub = "/subscriptions/00000000-0000-0000-0000-000000000011"
    inputs = _base_context_inputs(sub)
    doc = collector.derive_quick_wins(
        **inputs,
        scope_request={
            "reporting": {},
            "workload_context": {
                "environment_tier": "production",
                "lifecycle": "time_boxed",
                "expected_lifespan_months": 6,
            },
        },
    )
    rules = _rules_by_id(doc)
    # Time-boxed production STILL requires locks and resilient SQL backups
    assert rules["RE-MISSING-LOCKS"]["status"] == "observed"
    assert rules["RE-MISSING-LOCKS"]["affected_count"] == 1
    assert "context_reason" not in rules["RE-MISSING-LOCKS"]
    assert rules["RE-SQL-BACKUP-LRS"]["status"] == "observed"
    assert rules["RE-SQL-BACKUP-LRS"]["affected_count"] == 1
    # But 1-3yr commitments ARE excluded for a 6-month time-boxed workload
    assert rules["CO-ADVISOR-SAVINGS"]["context_excluded_count"] == 2
    assert rules["CO-ADVISOR-SAVINGS"]["affected_count"] == 2


def test_workload_context_preserves_unknown_when_probes_fail_even_in_lab():
    sub = "/subscriptions/00000000-0000-0000-0000-000000000012"
    inputs = _base_context_inputs(sub)
    inputs["extended_obs"][0]["locks_error"] = "AuthorizationFailed"
    inputs["recovery_obs"][0]["error"] = "AuthorizationFailed"
    inputs["advisor_obs"][0]["error"] = "AuthorizationFailed"
    doc = collector.derive_quick_wins(
        **inputs,
        scope_request={
            "reporting": {},
            "workload_context": {"environment_tier": "lab_poc", "lifecycle": "ephemeral"},
        },
    )
    rules = _rules_by_id(doc)
    assert rules["RE-MISSING-LOCKS"]["status"] == "unknown"
    assert rules["RE-SQL-BACKUP-LRS"]["status"] == "unknown"
    assert rules["CO-ADVISOR-SAVINGS"]["status"] == "unknown"


def test_workload_context_all_commitment_advisor_items_marks_rule_not_applicable():
    sub = "/subscriptions/00000000-0000-0000-0000-000000000013"
    inputs = _base_context_inputs(sub)
    inputs["advisor_obs"][0]["items"] = inputs["advisor_obs"][0]["items"][:2]  # commitments only
    doc = collector.derive_quick_wins(
        **inputs,
        scope_request={
            "reporting": {},
            "workload_context": {"environment_tier": "sandbox", "lifecycle": "ephemeral"},
        },
    )
    rules = _rules_by_id(doc)
    assert rules["CO-ADVISOR-SAVINGS"]["status"] == "not_applicable"
    assert rules["CO-ADVISOR-SAVINGS"]["affected_count"] == 0
    assert rules["CO-ADVISOR-SAVINGS"]["context_excluded_count"] == 2


def test_workload_context_high_risk_lab_does_not_suppress_locks_or_sql_lrs():
    sub = "/subscriptions/00000000-0000-0000-0000-000000000014"
    inputs = _base_context_inputs(sub)
    doc = collector.derive_quick_wins(
        **inputs,
        scope_request={
            "reporting": {},
            "workload_context": {
                "environment_tier": "lab_poc",
                "criticality": "mission_critical",
                "data_sensitivity": "regulated",
            },
        },
    )
    rules = _rules_by_id(doc)
    assert rules["RE-MISSING-LOCKS"]["status"] == "observed"
    assert rules["RE-MISSING-LOCKS"]["affected_count"] == 1
    assert "context_reason" not in rules["RE-MISSING-LOCKS"]
    assert rules["RE-SQL-BACKUP-LRS"]["status"] == "observed"
    assert rules["RE-SQL-BACKUP-LRS"]["affected_count"] == 1


def test_workload_context_time_boxed_lifespan_respects_commitment_term():
    sub = "/subscriptions/00000000-0000-0000-0000-000000000015"
    rg = f"{sub}/resourcegroups/rg-workload"
    inputs = _base_context_inputs(sub)
    inputs["advisor_obs"][0]["items"] = [
        {"id": "adv-1y", "targetResourceId": f"{rg}/providers/microsoft.compute/virtualmachines/vm1", "category": "Cost", "problem": "Buy 1-year Virtual Machine Reserved Instance", "solution": "Purchase 1-year reservation", "annualSavingsAmount": 1200, "savingsCurrency": "USD"},
        {"id": "adv-3y", "targetResourceId": f"{rg}/providers/microsoft.compute/virtualmachines/vm2", "category": "Cost", "problem": "Buy 3-year Virtual Machine Reserved Instance", "solution": "Purchase 3-year reservation", "annualSavingsAmount": 2400, "savingsCurrency": "USD"},
        {"id": "adv-rs", "targetResourceId": f"{rg}/providers/microsoft.compute/virtualmachines/vm3", "category": "Cost", "problem": "Right-size underutilized virtual machine", "annualSavingsAmount": 500, "savingsCurrency": "USD"},
    ]
    # 36-month time-boxed production keeps both 1-year and 3-year reservations
    doc_36 = collector.derive_quick_wins(
        **inputs,
        scope_request={
            "reporting": {},
            "workload_context": {
                "environment_tier": "production",
                "lifecycle": "time_boxed",
                "expected_lifespan_months": 36,
            },
        },
    )
    rules_36 = _rules_by_id(doc_36)
    assert rules_36["CO-ADVISOR-SAVINGS"]["affected_count"] == 3
    assert "context_excluded_count" not in rules_36["CO-ADVISOR-SAVINGS"]

    # 24-month time-boxed production excludes only 3-year reservation, keeps 1-year + right-size
    doc_24 = collector.derive_quick_wins(
        **inputs,
        scope_request={
            "reporting": {},
            "workload_context": {
                "environment_tier": "production",
                "lifecycle": "time_boxed",
                "expected_lifespan_months": 24,
            },
        },
    )
    rules_24 = _rules_by_id(doc_24)
    assert rules_24["CO-ADVISOR-SAVINGS"]["context_excluded_count"] == 1
    assert rules_24["CO-ADVISOR-SAVINGS"]["affected_count"] == 2
    assert f"{rg}/providers/microsoft.compute/virtualmachines/vm2" not in rules_24["CO-ADVISOR-SAVINGS"]["sample_resource_ids"]


def test_missing_configuration_evidence_is_unknown_not_not_applicable():
    inputs = _base_context_inputs("/subscriptions/00000000-0000-0000-0000-000000000016")
    inputs["config_obs"] = []
    rules = _rules_by_id(collector.derive_quick_wins(**inputs, scope_request={"reporting": {}}))
    for rule in rules.values():
        assert not (rule["status"] == "not_applicable" and rule.get("incomplete_reason")), rule["rule_id"]
    assert rules["RE-APP-ALWAYSON"]["status"] == "unknown"


def test_static_scan_lists_declared_resources_with_source_lines(tmp_path):
    (tmp_path / "main.bicep").write_text(
        "/* header\n   block */\nresource vnet 'Microsoft.Network/virtualNetworks@2024-01-01' = {}\n",
        encoding="utf-8",
    )
    summary, _ = collector.scan_static_iac_and_cicd(tmp_path, ["main.bicep"], "2026-01-01T00:00:00Z")
    assert summary["declared_resources"] == [
        {"file": "main.bicep", "line": 3, "symbol": "vnet", "type": "Microsoft.Network/virtualNetworks"}
    ]
    assert summary["counts"]["bicep_resource_count"] == 1



