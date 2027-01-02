# APEX User Guide

Complete guide to installing, configuring, and running **APEX** (`apex@apex-plugins`) across **VS Code**, **GitHub Copilot CLI**, and **GitHub Copilot App**.

## Contents

1. [Quickstart & Host Setup](#1-quickstart--host-setup)
2. [End-to-End 7-Step APEX Workflow](#2-end-to-end-7-step-apex-workflow)
3. [Day-to-Day Usage: Prompts, Slash Commands & Skills](#3-day-to-day-usage-prompts-slash-commands--skills)
4. [Standalone Capabilities](#4-standalone-capabilities)
5. [Enterprise Adoption & Security](#5-enterprise-adoption--security)
6. [Troubleshooting & FAQ](#6-troubleshooting--faq)

---

## 1. Quickstart & Host Setup

### Prerequisites

| Tool | Minimum Version | Required For | Verification |
|---|---|---|---|
| **Node.js** | 26 LTS (`>=26.13.1`) | `apex-mcp`, `pretool-guard` | `node --version` |
| **Python** | 3.15 (`>=3.15.0`) with `sqlite3` FTS5 | `apex-recall` session state & governance discovery | `python --version` |
| **GitHub Copilot CLI** | `v1.0.128-2+` feature build, or a later 1.1-capable stable | Agent Plugins 1.1 single-store install, portable hooks, and CLI usage | `copilot --version` (build revision is not shown) |
| **Azure CLI** | `>=2.55.0` | Live governance discovery (Step 3.5), previews, deploys | `az version` |
| **Bicep** or **Terraform** | Bicep `>=0.21.0` / Terraform `>=1.11.0` | IaC validation, preview, and deployment (Steps 5–6) | `bicep --version` / `terraform version` |
| **Azure Developer CLI (`azd`)** | Latest GA *(optional)* | Bicep `azd provision` / `azd up` workflows | `azd version` |

Verify Python FTS5 support:

```bash
python -c "import sqlite3; c=sqlite3.connect(':memory:'); c.execute('CREATE VIRTUAL TABLE p USING fts5(x)'); print('FTS5_OK')"
```

### Automated Setup Scripts (Per Environment)

Use the maintained setup scripts in [`scripts/`](../scripts/) to verify or install prerequisites and install, update, or uninstall `apex@apex-plugins` in one step. Minimum versions are tracked in [`scripts/prereqs.json`](../scripts/prereqs.json) and validated against `package.json` and `pyproject.toml` on every release build so scripts never drift.

#### Windows (PowerShell + `winget`)

```powershell
# Download and inspect first (recommended)
irm https://raw.githubusercontent.com/jonathan-vella/apex-plugins/main/scripts/setup-windows.ps1 -OutFile setup-windows.ps1

# Core prerequisites (Node 26 LTS, Python 3.15 + FTS5, Copilot CLI) + install APEX
.\setup-windows.ps1

# Also install Azure CLI, Bicep, Terraform, and azd
.\setup-windows.ps1 -WithAzureTools

# Check prerequisites only (no installs)
.\setup-windows.ps1 -VerifyOnly

# Update or uninstall (checks that VS Code / Copilot App are closed first)
.\setup-windows.ps1 -Update
.\setup-windows.ps1 -Uninstall
```

#### macOS (Apple Silicon M1+ + Homebrew)

Native macOS support requires **Apple Silicon (M1+) with Homebrew**. On Intel Macs, use GitHub Codespaces, Remote Linux + VS Code Remote SSH, or a local Linux VM with `setup-linux.sh`.

```bash
# Download and inspect first (recommended)
curl -fsSLO https://raw.githubusercontent.com/jonathan-vella/apex-plugins/main/scripts/setup-macos.sh
chmod +x setup-macos.sh

# Core prerequisites + install APEX
./setup-macos.sh

# Also install Azure CLI, Bicep, Terraform, and azd
./setup-macos.sh --with-azure-tools

# Check prerequisites only, update, or uninstall
./setup-macos.sh --verify-only
./setup-macos.sh --update
./setup-macos.sh --uninstall
```

#### Linux & WSL2

```bash
# Download and inspect first (recommended)
curl -fsSLO https://raw.githubusercontent.com/jonathan-vella/apex-plugins/main/scripts/setup-linux.sh
chmod +x setup-linux.sh

# Core prerequisites + install APEX
./setup-linux.sh

# Also install Azure CLI, Bicep, Terraform, and azd
./setup-linux.sh --with-azure-tools

# Check prerequisites only, update, or uninstall
./setup-linux.sh --verify-only
./setup-linux.sh --update
./setup-linux.sh --uninstall
```

On Linux, runtime versions that are newer than the distribution repositories provide are installed under `~/.local` instead of replacing system packages.

#### Script Options Summary

| Option (macOS / Linux) | Option (Windows) | Behavior |
|---|---|---|
| *(default)* | *(default)* | Checks/installs core prerequisites (Node 26 LTS, Python 3.15 + FTS5, Copilot CLI), installs mandatory `microsoft-docs@awesome-copilot` + `azure@awesome-copilot`, and installs all 4 `apex-plugins` packages (`apex`, `apex-diagrams`, `apex-rfi-rfp`, `apex-ops`) |
| `--with-azure-tools` | `-WithAzureTools` | Also installs Azure CLI, Bicep, Terraform, and Azure Developer CLI (`azd`) |
| `--verify-only` | `-VerifyOnly` | Read-only check of installed versions and Python FTS5 (makes no changes; exits non-zero if anything is missing) |
| `--update` | `-Update` | Ensures mandatory `awesome-copilot` prerequisites and updates/installs all 4 `apex-plugins` packages (use the latest `v1.8.0+` setup script when migrating from `v1.7.0`; on Windows, guards against open VS Code / Copilot App file locks) |
| `--uninstall` | `-Uninstall` | Uninstalls the 4 `apex-plugins` packages (pass `--include-prerequisites` / `-IncludePrerequisites` to also uninstall `microsoft-docs` and `azure`) |

### Single-Store Installation (Manual)

Install **once** via Copilot CLI so all three hosts share `~/.copilot/installed-plugins/`:

```bash
# 1. Mandatory official prerequisites
copilot plugin install microsoft-docs@awesome-copilot
copilot plugin install azure@awesome-copilot

# 2. Core APEX + optional companion plugins
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
copilot plugin install apex-diagrams@apex-plugins
copilot plugin install apex-rfi-rfp@apex-plugins
copilot plugin install apex-ops@apex-plugins
copilot plugin list
```

> **Avoid duplicate installs:** Do not also install `apex` separately inside VS Code's Agent Plugins marketplace UI after installing with Copilot CLI — VS Code automatically discovers `~/.copilot/installed-plugins/`.

### Update All Installed Plugins

Update every plugin in the current Copilot CLI store:

```bash
copilot plugin update --all
copilot plugin list
```

`--all` is global, not an APEX-only filter. For a complete APEX installation, it updates all four APEX packages (`apex`, `apex-diagrams`, `apex-rfi-rfp`, `apex-ops`) and both mandatory `awesome-copilot` prerequisites (`microsoft-docs`, `azure`). Verify the resulting installed package list with `copilot plugin list`.

### Verify Across Hosts

| Host | Supported OS | How to Start |
|---|---|---|
| **VS Code** | Windows, Linux, macOS (Apple Silicon) | Open Chat, select **`APEX`** from the agent picker, and run `/apex-health` |
| **GitHub Copilot CLI** | Windows, WSL2, Linux, macOS (Apple Silicon) | Run `copilot` in your workspace and invoke `/apex-health` or `/apex-start` |
| **GitHub Copilot App** | Windows (native + WSL2), macOS (Apple Silicon), Linux AppImage | Open your workspace folder, select **`APEX`**, and run `/apex-health` |

> **One-host-per-workspace rule:** Native Windows and WSL2 maintain separate `~/.copilot/` plugin stores, `PATH`s, and `az login` / `gh auth` sessions. Pick one host per workspace and do not mix native Windows and WSL2 runs on the same checkout.

### Repository Onboarding (`/apex-onboard` or Standalone CLI)

Onboarding prepares any folder or existing Git repository for APEX with your team's defaults, local guardrails, and (optionally) automated Azure Policy baseline collection. If you open a **plain folder** (not yet a Git repo), `/apex-onboard` offers to initialize it as a Git repository (`git init -b main`) automatically. Everything is **opt-in**, **previews changes before writing**, and is **safe to re-run** without overwriting your existing `.gitignore` or `lefthook.yml` entries.

#### Option A — Guided Setup in Copilot *(Recommended)*

1. Open your target repository in **VS Code**, **Copilot CLI**, or **Copilot App** and select **`APEX`**.
2. Run:
   ```text
   /apex-onboard
   ```
3. Choose which modules to enable from the interactive checklist:

| Module | What it adds to your repo | Best for |
|---|---|---|
| **Repo Hygiene & Defaults** (`repo-hygiene`) | Managed `.gitignore` rules + `.apex/defaults.json` (preferred IaC tool, default Azure region, naming prefix, mandatory tags) | Every repo — `/apex-start` reads these defaults automatically so you aren't re-asked per project |
| **Git Hooks** (`git-hooks`) | `lefthook.yml` + pre-commit checks for Bicep/Terraform lint and accidental secret/private-state commits | Catching issues before `git push` |
| **Repo Copilot Hooks** (`copilot-hooks`) | `.github/hooks/apex-repo-hooks.json` (blocks agent writes to `.env`, keys, or raw private policy snapshots) | Extra safety layered on top of APEX's built-in guardrail |
| **PR CI IaC Validation** (`ci-iac-validation`) | `.github/workflows/apex-iac-validate.yml` (read-only PR checks for Bicep build / Terraform validate; no Azure login needed) | Fast PR checks on `infra/` and `agent-output/` |
| **MG Governance Baseline** (`governance-baseline`) | Least-privilege Entra OIDC bootstrap script + `.github/workflows/apex-governance-baseline.yml` (refreshes `.github/data/governance-policy-baseline.json.gz` via PR every 3 days) | **Private repos** that want cached Management Group Azure Policy baselines |

4. Review the dry-run file list and confirm to write the files.

#### One-Time Activation Steps *(Only for Modules You Enabled)*

- **If you enabled `git-hooks`**: install the hooks locally once:
  ```bash
  lefthook install
  ```
- **If you enabled `governance-baseline`** *(private repos only)*: run the generated OIDC bootstrap script once (creates an Entra app with OIDC — no client secrets — and a read-only 7-action custom RBAC role at your Management Group), then run the workflow:
  - **Windows (PowerShell):**
    ```powershell
    .\scripts\setup-apex-governance-oidc.ps1 -ManagementGroupId <your-mg-id>
    ```
  - **macOS / Linux / WSL2 (Bash):**
    ```bash
    bash scripts/setup-apex-governance-oidc.sh <your-mg-id>
    ```
  - Then trigger **Actions → APEX Governance Policy Baseline → Run workflow** to open the initial baseline PR.

> **Security note:** `governance-baseline` fails closed on public repositories because policy baselines contain subscription IDs and policy assignments. Committed baselines speed up pre-Architecture awareness and Phase 0.45 cached runs, while formal `corp-policy-v1` IaC/Deploy gates still require authorized private rule evidence.

#### Option B — Standalone CLI *(For Scripting & Platform Teams)*

Use the bundled `apex-onboard.mjs` script directly to automate onboarding across multiple repositories. Always run with `--dry-run` first to preview changes.

**Windows (PowerShell):**
```powershell
$onboard = Get-Item "$HOME\.copilot\installed-plugins\*\apex\server\scripts\apex-onboard.mjs" | Select-Object -First 1 -ExpandProperty FullName

# 1. Preview changes (writes nothing)
node $onboard --workspace . --modules repo-hygiene,git-hooks,ci-iac-validation --iac bicep --region swedencentral --dry-run

# 2. Apply changes
node $onboard --workspace . --modules repo-hygiene,git-hooks,ci-iac-validation --iac bicep --region swedencentral
```

**macOS / Linux / WSL2 (Bash):**
```bash
ONBOARD="$(ls "$HOME"/.copilot/installed-plugins/*/apex/server/scripts/apex-onboard.mjs | head -n 1)"

# 1. Preview changes (writes nothing)
node "$ONBOARD" --workspace . --modules repo-hygiene,git-hooks,ci-iac-validation --iac bicep --region swedencentral --dry-run

# 2. Apply changes
node "$ONBOARD" --workspace . --modules repo-hygiene,git-hooks,ci-iac-validation --iac bicep --region swedencentral
```

Add `--init-git` if starting from a plain folder (not yet a Git repo), and add `governance-baseline` (with `--mg-id <your-mg-id>`) and/or `copilot-hooks` to `--modules` as needed. Run `node "$ONBOARD" --help` to see all flags (`--default-branch`, `--naming-prefix`, `--policy-source`, `--oidc-trust-mode`, `--json`).

---

## 2. End-to-End 7-Step APEX Workflow

APEX coordinates a gated, evidence-backed delivery pipeline from initial requirements through live deployment and as-built documentation. You interact with a single visible agent — **`APEX`** — which delegates to 12 hidden specialist agents and runs adversarial reviews with built-in **`rubber-duck`**.

```mermaid
flowchart TD
    S1["Step 1: Requirements<br/>(apex:requirements)"] --> S2["Step 2: Architecture & Cost<br/>(apex:architect + cost-estimate-subagent)"]
    S2 --> S3["Step 3: Design Diagrams & ADRs (Optional)<br/>(apex:design)"]
    S2 --> S35
    S3 --> S35["Step 3.5: Azure Governance<br/>(apex:governance)"]
    S35 --> S4["Step 4: IaC Planning<br/>(apex:iac-planner)"]
    S4 --> S5["Step 5: IaC CodeGen — Bicep or Terraform<br/>(apex:codegen + iac-validate-subagent)"]
    S5 --> G{"Human Approval Gate<br/>(Preview + Policy Precheck)"}
    G -->|Approved| S6["Step 6: Deploy<br/>(apex:deploy + iac-preview + policy-precheck)"]
    S6 --> S7["Step 7: As-Built Documentation<br/>(apex:as-built)"]

    S1 -.-> RD["rubber-duck Adversarial Review<br/>+ apex_review(record)"]
    S2 -.-> RD
    S35 -.-> RD
    S4 -.-> RD
```

### Step-by-Step Breakdown

| Step | Specialist Agent | What It Does | Primary Outputs (`agent-output/<project>/`) |
|---|---|---|---|
| **1 — Requirements** | `requirements` | Captures functional, NFR, security, compliance, and region requirements via structured `ask_user` forms | `01-requirements.md`, `sku-manifest.{json,md}` |
| **2 — Architecture** | `architect` + `cost-estimate-subagent` | Evaluates Azure Well-Architected Framework pillars, selects services/SKUs, builds deterministic retail-priced cost estimates, and renders WAF/cost charts | `02-architecture-assessment.md`, `03-des-cost-estimate.md`, `sku-manifest.{json,md}`, `assets/{02-waf-scores,03-des-cost-distribution,03-des-cost-projection}.png` |
| **3 — Design** *(optional)* | `design` | Generates 4K Azure Architecture Center SVG/PNG diagrams (`dlib.py`) and Architecture Decision Records (ADRs) | `03-des-adr-*.md`, `assets/03-des-diagram.{png,svg}` |
| **3.5 — Governance** | `governance` | Queries live Azure Policy assignments (including management-group inherited policies), classifies `deny`/`modify`/`deployIfNotExists`/`audit` effects | `04-governance-constraints.{md,json}`, `04-policy-property-map.json` |
| **4 — IaC Planning** | `iac-planner` | Plans Azure Verified Modules (AVM) for Bicep or Terraform, subnetting, naming, runtime/dependency diagrams, and policy property mapping | `04-implementation-plan.md`, `04-iac-contract.json`, `04-environment-manifest.json` |
| **5 — IaC CodeGen** | `codegen` + `iac-validate-subagent` | Generates production-ready Bicep (AVM) or Terraform (AVM-TF), runs lint/validate & security-baseline gates, emits handoff manifest | `infra/{bicep,terraform}/<project>/`, `05-implementation-reference.md`, `05-iac-handoff.json` |
| **6 — Deploy** | `deploy` + `iac-preview-subagent` + `policy-precheck-subagent` | Runs live L3 policy precheck and `what-if` / `terraform plan`, pauses for **explicit human approval**, then deploys | `06-deployment-summary.md` |
| **7 — As-Built** | `as-built` | Queries live deployed resources, renders as-built diagrams, and reports SKU drift and actual cost baselines without mutating infrastructure | `07-*.md` suite, `assets/07-ab-diagram.{png,svg}` |

### Gates, Checkpoints & Reviews

- **Gated transitions:** `apex_session` (backed by bundled Python 3.15 `apex-recall`) records every step transition, decision, and checkpoint in `agent-output/<project>/_meta/00-session-state.json`.
- **Adversarial reviews:** Key deliverables are reviewed by the built-in read-only `rubber-duck` reviewer and recorded via `apex_review`. Unresolved `must_fix` findings block forward transitions until resolved or explicitly risk-authorized.
- **No unapproved cloud writes:** Live deployments happen only in Step 6 (`deploy`) after preview, L3 policy precheck, and explicit human confirmation, reinforced by the advisory `preToolUse` guardrail (`pretool-guard.mjs`).

---

## 3. Day-to-Day Usage: Prompts, Slash Commands & Skills

### Slash Commands

| Command | Purpose |
|---|---|
| `/apex-onboard` | Onboard a repository (least-privilege MG policy baseline OIDC + GH Action, Git hooks, `.apex/defaults.json`, repo Copilot hooks, PR IaC validation) |
| `/apex-start` | Start a new APEX project (runs project-name checks, initializes session state, enters Step 1) |
| `/apex-resume` | Resume an existing project from its latest verified checkpoint (`apex_session(action="handoff")`) |
| `/apex-waf-assess` | Run a standalone Well-Architected Framework assessment on an existing workload (`azure`, `iac`, or `combined`) |
| `/apex-health` | Check plugin version, Node 26 LTS, Python 3.15 + FTS5, `apex-mcp`, mandatory `microsoft-docs` + `azure` prerequisites, companions, and optional `az` login |
| `/apex-rfi-rfp` | Draft and audit customer RFI/RFP/BAFO pursuit packages, Excel financial models, and SKU deprecations |
| `/apex-github-operations` | Create branches, conventional commits, pushes, and PRs following target-repository conventions |
| `/apex-adapt-archetype` | Adapt and preview the CoE Contoso University archetype into a vended workload spoke (never deploys) |

### Example Prompts

**Start a new end-to-end workload:**
```text
/apex-start
Build a private, zone-redundant web API and PostgreSQL platform in Sweden Central using Bicep AVM.
```

**Resume where you left off (even in a new chat or host):**
```text
/apex-resume my-api-platform
```

**Run a targeted architecture or cost check:**
```text
Using APEX, estimate monthly retail costs for Container Apps (2-10 replicas), PostgreSQL Flexible Server (GP D2ds_v5, HA), and Key Vault in westeurope.
```

**Run live Azure governance discovery on a subscription:**
```text
Run APEX governance discovery against my current Azure subscription and highlight any deny policies that affect Storage or Key Vault.
```

**Check environment health (including Azure CLI login):**
```text
/apex-health checkAz=true
```

### Skill Inventory Across the 4 APEX Plugins + 2 Mandatory Prerequisites

Background domain skills auto-load when relevant (`user-invocable: false`), while the 8 intentional workflows (`/apex-start`, `/apex-resume`, `/apex-onboard`, `/apex-waf-assess`, `/apex-health`, `/apex-rfi-rfp`, `/apex-github-operations`, `/apex-adapt-archetype`) are available directly via `/`:

| Package | Skills |
|---|---|
| **`apex` (`14` core skills)** | **Workflows (5):** `/apex-start`, `/apex-resume`, `/apex-onboard`, `/apex-waf-assess`, `/apex-health`<br>**Domain & Engine (9):** `apex-workflow-engine`, `apex-azure-defaults`, `apex-azure-adr`, `apex-azure-artifacts`, `apex-azure-governance-discovery`, `apex-iac-common`, `apex-azure-bicep-patterns`, `apex-terraform-patterns`, `apex-mermaid` |
| **`apex-diagrams` (`1` skill)** | `apex-python-diagrams` (zero-pip 4K SVG/PNG Azure Architecture Center diagrams with 706 Azure v23 icons) |
| **`apex-rfi-rfp` (`1` skill)** | `/apex-rfi-rfp` (commercial/technical pursuit engine, retirement audit, and OOXML/formula AST verification) |
| **`apex-ops` (`2` skills)** | `/apex-github-operations`, `/apex-adapt-archetype` |
| **Mandatory Upstream Prerequisites** | `microsoft-docs@awesome-copilot` (`microsoft-docs`) + `azure@awesome-copilot` (28 official Azure skills including `azure-reliability`, `azure-compliance`, `azure-diagnostics`, `azure-kusto`, `azure-quotas`, `azure-storage`, `azure-compute`, `azure-kubernetes`, `azure-cloud-migrate`, `azure-upgrade`) |

> **Precedence Rule (`azd` & IaC):** In any APEX workspace, `apex-iac-common` (co-located `infra/{iac}/{project}/azure.yaml` with `infra.path: .`, `{project}-{env}`, and `azd provision` gated by `05-iac-handoff.json` + L3 `06-policy-precheck.json`) **strictly overrules** upstream `azure-prepare`, `azure-validate`, `azure-deploy`, and `azure-enterprise-infra-planner`. Repo-root `azure.yaml` and `.azure/plan.md` are blocked by `preToolUse` and baseline validation.

---

## 4. Standalone Capabilities

You do not need to run the full 7-step delivery workflow to get value from APEX. Ask `APEX` directly for any of these standalone workflows:

### Standalone Well-Architected Framework (WAF) Assessment (`/apex-waf-assess`)

Assess an existing Azure workload without generating IaC or deploying changes. Select **`APEX`** and invoke `/apex-waf-assess`:

```text
/apex-waf-assess

Project: my-workload-waf
Scenario: requirements_led
Source: azure
Visual charts: true
Action register: true

Azure read scope:
- Tenant ID: <TENANT_ID>
- Subscriptions: <SUBSCRIPTION_IDS>
- Resource groups: all
- Allowed read categories: configuration, topology, utilization, operations, recovery, billing, policy
- Guardrails: Read-only access only. Do not read secrets, keys, connection strings, or certificates, and do not modify Azure resources.
```

- **Scenarios:** `requirements_led` (guided `requirements` forms for business targets & operating practices, with `Unknown` accepted) or `evidence_only` (assesses observed Azure/IaC state directly).
- **Sources:** `azure` (live read-only subscriptions), `iac` (local Bicep/Terraform/`azure.yaml`/diagrams — delete `Azure read scope` and add `IaC and diagrams: - Paths: ...`), or `combined` (both, detecting deployment drift).
- **Outputs (`agent-output/<project>/`):** Five-pillar WAF report + deterministic `_meta/waf-scores.json`, existing-state architecture diagram, Cost Management report with PNG/SVG visual charts (`02-waf-posture`, `03-cost-trends`, `03-cost-drivers`), prioritized Markdown + Excel Action Register (`04-assessment-action-register.md` / `.xlsx`), and optional Microsoft WAF / WARP CSV export.

### Other Standalone Workflows

- **RFI / RFP / BAFO Pursuits (`apex-rfi-rfp`):** Analyze customer RFIs/RFPs, audit proposed SKUs against bundled Azure deprecation data, validate retail pricing, and draft grounded technical responses.
- **Architecture Diagrams (`apex-python-diagrams`, `apex-mermaid`):** Generate editable Mermaid diagrams or zero-pip 4K SVG/PNG Azure Architecture Center diagrams (`dlib.py` + embedded official Azure v23 icons).
- **Read-Only Azure Assessments (via `azure@awesome-copilot` under APEX read-only guardrails):**
  - **Well-Architected & Reliability (`azure-reliability`):** Zone redundancy, health probes, and failover readiness assessment (read-only gap analysis only).
  - **Compliance & Security (`azure-compliance`):** Security posture checks, Key Vault certificate/secret expiration audits, and orphaned resource detection.
  - **Cloud Migration & Upgrades (`azure-cloud-migrate`, `azure-upgrade`):** AWS/GCP/Heroku/K8s-to-Azure migration readiness; Functions Consumption → Flex Consumption and Azure Cache for Redis → Azure Managed Redis read-only assessments.
  - **Diagnostics (`azure-diagnostics`, `azure-kusto`):** KQL-backed troubleshooting for Container Apps, AKS, App Service, Functions, and Service Bus.

---

## 5. Enterprise Adoption & Security

### Immutable Version Pinning

For regulated or team repositories, pin the marketplace to an immutable peeled commit SHA (resolve via `git ls-remote https://github.com/jonathan-vella/apex-plugins 'refs/tags/v1.8.0^{}'`) or release tag in `.github/copilot/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "apex-plugins": {
      "source": "github",
      "repo": "jonathan-vella/apex-plugins",
      "ref": "20fe6f34356f78f6ef66216d91c2bbaa92b6c6cf"
    }
  },
  "enabledPlugins": {
    "microsoft-docs@awesome-copilot": true,
    "azure@awesome-copilot": true,
    "apex@apex-plugins": true,
    "apex-diagrams@apex-plugins": true,
    "apex-rfi-rfp@apex-plugins": true,
    "apex-ops@apex-plugins": true
  }
}
```

### Offline `apex-mcp` & Official Prerequisite Plugins

- `apex` starts **only** its offline `apex-mcp` stdio server (`node ${PLUGIN_ROOT}/server/dist/index.mjs`), frozen to the installed commit SHA.
- Live Azure MCP and Microsoft Learn documentation capabilities are provided by the mandatory official **`azure@awesome-copilot`** (`microsoft/azure-skills`) and **`microsoft-docs@awesome-copilot`** (`MicrosoftDocs/mcp`) plugins.

### Three-Store Storage Contract

APEX never writes inside `${PLUGIN_ROOT}`. State is cleanly separated across three stores:

| Store | Location | Git-Tracked? | Purpose |
|---|---|---|---|
| **Canonical project state** | `<workspace>/agent-output/<project>/_meta/00-session-state.json` | Optional (per-worktree) | Workflow state, decisions, checkpoints, and artifacts |
| **Derived FTS5 index cache** | `${PLUGIN_DATA}/recall/<sha256(realpath(workspace))[:16]>.db` | Never | Fast local recall index; auto-rebuilds on schema bump |
| **Private governance scope** | `${XDG_STATE_HOME:-~/.local/state}/apex/policy/<workspace-digest>/` | Never | Owner-only raw Azure Policy definitions/assignments (outside repo & cache) |

### Advisory Portable `PreToolUse` Safety Guardrail

Root `hooks.json` registers one Agent Plugins 1.1 portable `PreToolUse` handler. Supporting clients launch `server/scripts/pretool-guard.mjs`, send one normalized event on stdin, and receive either an exact deny decision or no opinion. In workspaces containing `agent-output/`, the handler denies mutating cloud commands (`az deployment create`, `az group create/delete`, `az resource delete`, `az policy create/delete`, `azd up/provision/down/deploy`, `terraform apply/destroy`) unless Step 6 (`deploy`) is actively `in_progress`. Read-only and preview commands (`what-if`, `plan`, `validate`, `show`, `list`) receive no opinion and remain subject to the host's normal permission policy; non-APEX workspaces are unaffected.

`com.github.copilot/hooks/hooks.json` is the Copilot App compatibility bridge for builds that expose Copilot hook registration. The shared script selects the result vocabulary from the incoming event shape: closed Agent Plugins 1.1 output for `PreToolUse`, or the Copilot `preToolUse` result envelope. Hosts that load both mechanisms may invoke the handler twice, so rollout tests assert that both invocations preserve the same denial rather than allowing a call through.

**Limitation: a hook timeout fails open.** Copilot blocks the call if a `preToolUse` hook crashes, but runs it if the hook times out, and a plugin cannot change that. The bridge allows 30 seconds, but treat the guardrail as advisory: Azure RBAC and Policy are the enforced boundary.

---

## 6. Troubleshooting & FAQ

### Agent Plugins 1.1 Host or Hook Errors

- **`plugin.json` or component schema is unsupported:** The APEX Agent Plugins 1.1 line requires an Agent Plugins 1.1-capable host. Use Copilot CLI `v1.0.128-2` or a later release explicitly advertising 1.1 support; an earlier build can print `1.0.128` while lacking portable hooks. Upgrade the host instead of changing the canonical `$schema` back to 1.0.
- **The package loads but its guard never runs:** this is the symptom of a Copilot build that predates the 1.1 hook implementation. Confirm the exact build channel/revision and retain the authoritative Step 6, policy, and preview gates until the host's portable hook is verified.
- **Portable hook output is rejected:** Root `hooks.json` handlers must return no output for no opinion or exactly one of the event's closed result objects. APEX's `PreToolUse` denial is exactly `{ "decision": "deny", "reason": "..." }`.
- **Hook appears to run twice:** During the App compatibility window, the package intentionally contains root `plugins/apex/hooks.json` and the Copilot extension bridge. If a host executes both, verify that neither result allows the call; remove the bridge only after the supported App build proves the portable hook runs before execution.
- **Older clients cannot load APEX:** Use the last 1.0 APEX release for that client or upgrade to a 1.1-capable build. Do not mix 1.0 and 1.1 component schema identifiers within one package.
- **A guard returns no opinion:** The portable guard is advisory. Authoritative deployment approval still depends on Step 6, L3 policy precheck, and the deployment harness; do not treat silent hook output as approval.

### Windows: Updating or Uninstalling the Plugins

On Windows, VS Code's Local Agent Host and Copilot App can hold open file handles inside `~/.copilot/installed-plugins/`:

1. Close **all** VS Code and GitHub Copilot App windows.
2. Run the latest `v1.8.0+` setup script in PowerShell (which also migrates pre-split `v1.7.0` installs by installing mandatory `microsoft-docs@awesome-copilot` + `azure@awesome-copilot` and all 4 `apex-plugins` packages):
   ```powershell
   $s = Join-Path $env:TEMP "apex-setup.ps1"
   Invoke-RestMethod -Uri "https://raw.githubusercontent.com/jonathan-vella/apex-plugins/main/scripts/setup-windows.ps1" -OutFile $s
   & $s -Update
   # Or to uninstall all 4 APEX plugins (add -IncludePrerequisites to also remove microsoft-docs & azure):
   & $s -Uninstall
   Remove-Item $s -Force
   ```
   Or manually via Copilot CLI:
   ```powershell
   copilot plugin update --all
   copilot plugin list
   ```
   This global command is not APEX-only: it updates every installed plugin, including all four APEX packages and the mandatory `microsoft-docs` and `azure` prerequisites.
3. Reopen VS Code. If updated agents or MCP tools do not appear right away, open the Command Palette and run **Developer: Restart Local Agent Host**.

### Copilot CLI `--sandbox`

Copilot CLI `--sandbox` works out of the box with `apex-mcp` stdio transport and workspace reads/writes — **keep sandboxing enabled by default**. Only live Azure deployment commands (`azd` / `terraform apply` in Step 6) require host network and Azure credential access after human preview approval.

### Corporate Proxy & Pricing Fallback

- Default `apex_cost` (`fetch_catalog`) queries `https://prices.azure.com/api/retail/prices` directly. If outbound HTTPS is blocked by a corporate proxy, configure `HTTPS_PROXY` / `NPM_CONFIG_REGISTRY` so the official `azure@awesome-copilot` MCP `pricing` tool can service fallback queries.

### Python FTS5 Missing or Wrong Python Version

Run `/apex-health` to see which Python interpreter APEX resolved. Ensure Python **3.15+** with stdlib `sqlite3` FTS5 is first on your GUI/shell `PATH`.

### FAQ

**Q: Can I use APEX in an existing (brownfield) repository without copying any APEX template files?**
Yes. APEX operates cleanly on any repository with zero APEX files. All project artifacts are written under `agent-output/<project>/`.

**Q: Why do I only see one `APEX` agent in my agent picker instead of 13?**
By design. `APEX` (`user-invocable: true`) is the single entry point that orchestrates the 12 internal specialist agents (`user-invocable: false`) so your agent picker stays clean and workflow gates are never bypassed.

**Q: Can I use Git worktrees with APEX?**
Yes. Each worktree gets its own canonical `agent-output/<project>/_meta/00-session-state.json` and its own isolated `${PLUGIN_DATA}/recall/<worktree-hash>.db` cache.

**Q: Does APEX work with `microsoft/azure-skills` and `microsoft-docs`?**
Yes — both `azure@awesome-copilot` and `microsoft-docs@awesome-copilot` are mandatory prerequisites that APEX composes with directly, with zero duplicated skills or MCP server collisions.
