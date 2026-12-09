---
name: apex-onboard
user-invocable: true
description: Interactive repository onboarding for APEX adopters — configures least-privilege Entra ID OIDC + MG Azure Policy baseline workflow, Git hooks, repo defaults, advisory Copilot hooks, and PR IaC validation.
---

# APEX Repository Onboarding (`/apex-onboard`)

Guided, idempotent repository onboarding backed by the bundled deterministic engine
`${PLUGIN_ROOT}/server/scripts/apex-onboard.mjs`.

## Procedure

1. **Preflight & inspect**
   - Call `apex_health(workspace=<absWorkspace>, checkAz=true)` to verify Node 26 LTS, Python 3.15 + FTS5, and Azure CLI readiness.
   - Check repository state (whether `.git` exists, visibility via `gh repo view --json visibility` if a remote exists, existing IaC files, hooks, workflows).
2. **Collect opt-in modules via `ask_user`**
   - **Plain folder / no GitHub remote yet**:
     - If the workspace does not have `.git`, include a boolean question (default `true`) offering to initialize Git (`git init -b main`) — pass `--init-git` (and optional `--default-branch`) when confirmed.
     - If the workspace has no `origin` GitHub remote yet, ask via `ask_user` whether to create a GitHub repository from the local folder (boolean, default `true`) and its visibility (`private` or `public`, default `private`) — pass `--create-github-repo --repo-visibility <private|public>` (and optional `--repo-name`) when confirmed. Creating a GitHub repository automatically implies `--init-git` on a plain folder.
   - Offer the 5 modular opt-in components in a single multi-select form:
     1. `governance-baseline` — Least-privilege Entra OIDC bootstrap + scheduled MG Azure Policy baseline workflow (every 3 days, PR mode).
     2. `git-hooks` — Windows-safe `lefthook.yml` + staged-content secret/private-state guard + IaC lint.
     3. `repo-hygiene` — Managed `.gitignore` block + `.apex/defaults.json` (`repo-defaults-v1`).
     4. `copilot-hooks` — Advisory repo-level `.github/hooks/apex-repo-hooks.json` (layered on top of the plugin's built-in `preToolUse` guardrail).
     5. `ci-iac-validation` — Read-only PR CI workflow (`permissions: {}`) for Bicep / Terraform validation.
   - Use this exact schema shape for the `modules` multi-select field in `ask_user` (`items` **must** be an object `{ "type": "string", "enum": [...] }`, never an array or `null`):
     ```json
     "modules": {
       "type": "array",
       "title": "Onboarding modules",
       "items": {
         "type": "string",
         "enum": ["governance-baseline", "git-hooks", "repo-hygiene", "copilot-hooks", "ci-iac-validation"]
       },
       "default": ["governance-baseline", "git-hooks", "repo-hygiene", "copilot-hooks", "ci-iac-validation"]
     }
     ```
   - Collect only inputs needed for selected modules (e.g. Management Group ID, preferred IaC tool, default Azure region, policy source preference). Do **not** prompt for `naming_prefix` or a resource suffix — CAF prefixes and deterministic unique suffixes are automated by `apex-azure-defaults` at IaC generation time (`naming_prefix` remains an optional manual override in `.apex/defaults.json` or via `--naming-prefix`).
   - **Public-repo privacy guard**: If repository visibility is `public` and `governance-baseline` is selected, stop and warn that `.github/data/governance-policy-baseline.json.gz` contains subscription IDs and policy assignments. Require explicit confirmation before passing `--allow-public-repo`.
3. **Preview with `--dry-run`**
   - Run `node "${PLUGIN_ROOT}/server/scripts/apex-onboard.mjs" --workspace <absWorkspace> --modules <csv> ... --dry-run --json` (adding `--init-git` if the user confirmed converting a plain folder to a Git repo).
   - Present the exact list of files to create/update (plus whether `git init`, `gh repo create` with visibility, and `lefthook install` will run), any warnings (e.g. `lefthook` not installed, Actions PR creation disabled), and any blockers.
   - **Missing `lefthook` with `git-hooks` selected**: If `lefthook` is not installed on PATH, offer to install it via `ask_user` (`winget install --id evilmartians.lefthook --exact` on Windows, `brew install lefthook` on macOS, or `npm install -g lefthook` on Linux/WSL) so `apex-onboard.mjs` can automatically run `lefthook install` during apply.
4. **Apply on explicit user confirmation**
   - If the user confirmed installing `lefthook`, install it first so `apex-onboard.mjs` detects it and runs `lefthook install` automatically during apply.
   - Re-run without `--dry-run` (passing `--create-github-repo --repo-visibility <private|public>` only when explicitly confirmed).
   - Never create a remote repository without explicit confirmation in steps 2 and 4.
   - Never run the generated OIDC bootstrap script (`scripts/setup-apex-governance-oidc.{ps1,sh}`) without explicit user confirmation — it creates Entra ID and Azure RBAC resources using one-time human admin privileges. See [OIDC Bootstrap Guide](references/oidc-bootstrap-guide.md).

## Contract & Security Boundaries

- **Least privilege**: The generated OIDC bootstrap creates the custom role `APEX Policy Baseline Reader` with only 7 read-only ARM actions — never broad `Reader` or `Contributor`, and zero client secrets.
- **`corp-policy-v1` boundary**: The committed `.github/data/governance-policy-baseline.json.gz` supports pre-Architecture awareness and Phase 0.45 cached runs; it does **not** bypass `corp-policy-v1` private-evidence gates (`--retain-rule-evidence` outside Git) for formal IaC/Deploy steps.
- **Advisory hooks**: Git hooks and `.github/hooks/apex-repo-hooks.json` are advisory developer guardrails — pair them with GitHub Secret Scanning and Push Protection.
