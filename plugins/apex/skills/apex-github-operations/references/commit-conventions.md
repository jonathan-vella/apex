<!-- ref:commit-conventions-v2 -->

# Conventional Commit Conventions

Message format, types, scopes, and trailers. For staging, safety, and push procedures see [scoped commit and push](git-commit.md).

## Format

```text
<type>[optional scope]: <description>

[optional body]

[optional footer(s)]
```

Check the target repository's recent history (`git --no-pager log -n 10 --oneline`) or commitlint config first; follow its conventions if stricter.

## Types

| Type | Purpose |
| --- | --- |
| `feat` | New feature or deliverable |
| `fix` | Bug fix |
| `docs` | Documentation, architecture artifacts, or diagrams only |
| `style` | Formatting/style (no logic change) |
| `refactor` | Code or template refactor (no feature/fix) |
| `perf` | Performance improvement |
| `test` | Add or update tests |
| `build` | Build system or dependencies |
| `ci` | CI/CD workflow or pipeline config |
| `chore` | Maintenance/misc |
| `revert` | Revert commit |

## Scopes

Infer scope from the target repository's history or changed area (for example `infra`, `bicep`, `terraform`, `docs`, `api`, `ci`, or the APEX `<project>` slug). Omit the scope when the change spans the whole repository.

## Breaking Changes

```text
# Exclamation mark after type/scope
feat!: remove deprecated endpoint

# BREAKING CHANGE footer
feat: allow config to extend other configs

BREAKING CHANGE: `extends` key behavior changed
```

## Trailers & Guidelines

- **One logical change per commit**, present tense, imperative mood (`add` not `added`, `fix` not `fixes`).
- **Header length**: target `< 72` characters (hard cap `100` when `commitlint` is active).
- **Issue references**: `Closes #123` or `Refs #456` in the footer (never leave empty placeholders).
- **Co-author trailer** (include unless the user explicitly asks to omit it):
  `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`
