<!-- ref:branch-strategy-v2 -->

# Branch Naming and Scope Strategy

Rules for branch naming and scope hygiene across target repositories.

## Target-Repo First

Before creating or validating a branch:

1. Check the target repository's `CONTRIBUTING.md`, existing branch names (`git --no-pager branch -a`), or CI workflow rules for repository-specific branch naming conventions.
2. When no repository-specific convention is defined, use standard descriptive prefixes below.

## Standard Prefixes

| Prefix | Typical Scope |
| --- | --- |
| `feat/` | New features, workloads, or cross-cutting deliverables |
| `fix/` | Bug fixes and defect remediation |
| `infra/` | Infrastructure-as-Code (`infra/bicep/`, `infra/terraform/`) and deployment config |
| `docs/` | Documentation, architecture assessments, ADRs, and diagrams |
| `refactor/` | Code or template restructuring without behavior change |
| `test/` | Test additions or updates |
| `ci/` | CI/CD workflows and pipeline configuration |
| `chore/` | Maintenance, dependency updates, and build tooling |
| `perf/` | Performance improvements |
| `build/` | Build system and packaging |
| `revert/` | Reverting a previous commit |

Automation branches (`dependabot/`, `renovate/`, `automation/`) are managed by tooling and should not be reused for manual work.

## Branch Creation

```sh
git checkout -b feat/fulcrum-dev-mvp
git checkout -b fix/appgw-waf-sku
git checkout -b infra/fulcrum-bicep
git checkout -b docs/architecture-assessment
```

## Pre-Commit / Pre-PR Check

Before committing or creating a PR:

1. **Verify current branch**: `git rev-parse --abbrev-ref HEAD` — refuse `main`, the repository default branch, or detached `HEAD`.
2. **Verify naming**: if the target repository defines a branch convention (including ticket-ID casing such as `feature/ABC-123-description`), enforce that convention; otherwise fall back to the standard prefixes above with lowercase kebab-case slugs.
3. **Verify scope coherence**: confirm staged/committed files belong to one logical change (if a narrow prefix like `docs/` or `infra/` expands into cross-cutting code changes, propose renaming to `feat/` or `fix/`, or splitting branches).
4. **Never rename implicitly**: if a branch name is invalid or mis-scoped, stop and propose `git branch -m <old> <new>` for user approval.
