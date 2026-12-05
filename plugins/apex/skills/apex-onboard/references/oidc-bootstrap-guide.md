# Least-Privilege Entra ID OIDC Bootstrap Guide

## Privilege Separation

| Role | Who Holds It | Scope & Lifetime |
|---|---|---|
| **Human Bootstrapper** | Platform/Security admin running `scripts/setup-apex-governance-oidc.{ps1,sh}` | One-time: Entra *Application Administrator* (or *Cloud Application Administrator*), Azure *Owner* or *User Access Administrator* (+ custom role creation) at MG scope, GitHub *Repo Admin*. |
| **Runtime Collector SP** | GitHub Actions workflow via OIDC | Ongoing: Custom role **`APEX Policy Baseline Reader`** (7 read-only actions only, zero write/delete/data actions, zero client secrets). |

## Exact 7 Read-Only Actions

```json
[
  "Microsoft.Management/managementGroups/read",
  "Microsoft.Management/managementGroups/descendants/read",
  "Microsoft.Resources/subscriptions/read",
  "Microsoft.Authorization/policyAssignments/read",
  "Microsoft.Authorization/policyDefinitions/read",
  "Microsoft.Authorization/policySetDefinitions/read",
  "Microsoft.Authorization/policyExemptions/read"
]
```

## Ancestor Management Group Inheritance

Assigning `APEX Policy Baseline Reader` at a child Management Group covers assignments and definitions at or below
that MG (plus Azure built-in definitions). If custom policy definitions live on an **ancestor MG**, `discover.py`
safely records `ancestor_scope_forbidden` and marks `coverage_status: "PARTIAL"`. To achieve `COMPLETE` coverage,
assign the same read-only role at the narrowly scoped authorized ancestor MG.

## GitHub Environment & `GITHUB_TOKEN` Notes

- The bootstrap script configures deployment branch protection on the `apex-governance` GitHub Environment (restricted
  to the default branch). If Environments are unavailable on your GitHub plan, it **fails closed** to a protected
  default-branch `ref:refs/heads/<default-branch>` federated subject rather than creating an unprotected environment.
- PRs opened with `GITHUB_TOKEN` do not automatically trigger `on: pull_request` workflows. If you require automated
  CI checks on baseline refresh PRs, use a narrowly scoped GitHub App token (contents + pull-requests write on this
  repo only).

## Visibility Change & Revocation Runbook

If a private repository containing `.github/data/governance-policy-baseline.json.gz` is ever made public:

1. Remove the baseline file and rewrite Git history with `git filter-repo --invert-paths --path .github/data/governance-policy-baseline.json.gz`.
2. Force-push cleaned branches/tags and delete the `chore/apex-governance-baseline` branch.
3. Delete or disable the Entra ID Federated Identity Credential (`apex-governance-oidc`) until the repo is private again.
