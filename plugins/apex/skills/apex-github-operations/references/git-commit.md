<!-- ref:git-commit-v2 -->
# Scoped Commit And Authorized Push

Commit, push, and PR operations are independent. A local commit needs `git`,
not an authenticated GitHub session. Load [issues and PRs](issues-and-prs.md)
only when that operation is requested.

## Inputs And Authorization

Record the requested action, repository, branch, approved files/hunks, and optional
commit subject. For push, also record the remote and outgoing commits.
An explicit combined request may authorize commit and push together; otherwise obtain
push authorization separately with `ask_user` before publishing.
Pushing updates any existing PR for that branch; disclose that effect before obtaining push approval.
When delegated, return `USER_INPUT_REQUIRED` to the interactive parent for missing scope or approvals.

## 1. Inspect Before Staging

1. Confirm repository root, active branch, and requested file scope.
   Refuse `main`, the repository default branch, and detached `HEAD` (see [branch strategy](branch-strategy.md)).
2. Verify author and committer identity:

   ```sh
   git var GIT_AUTHOR_IDENT
   git var GIT_COMMITTER_IDENT
   ```

   If identity is missing, stop and report it; do not invent an author or edit Git config without approval.
3. Inspect worktree changes and the entire existing index, including staged deletions:

   ```sh
   git --no-pager status --short
   git --no-pager diff --cached --name-status
   git --no-pager diff --name-status
   ```

4. Derive an explicit file list from the user's task, not every modified file.
   Exclude scratch, caches, and secrets by default (`_meta/`, `pricing-evidence/`, `*.retail-evidence/`, `.terraform/`, `*.tfstate*`, `.env*`, `*.pem`, `*.key`).
   APEX deliverables (`agent-output/<project>/` final artifacts/assets and `infra/<tool>/<project>/`) are eligible when the user requests committing their project output.
5. If the existing index contains unrelated or excluded changes, stop and report them.
   Do not unstage or overwrite the user's work. Preserve partially staged files and unrelated hunks.

## 2. Stage And Validate

Stage only approved paths (never `git add -A`, `git add .`, or wildcards that sweep in untracked/unrelated files):

```sh
git add -- path/to/approved-file
git --no-pager diff --cached --stat
git --no-pager diff --cached --check
```

Recheck the full index against the approved list after staging and review all relevant staged hunks
in bounded sections (including deletions and lockfile/generated changes).
If the index is empty, report that no commit was created and stop.
Run the smallest applicable repository checks and let the target repository's own git hooks run normally
(never pass `--no-verify`).

## 3. Create The Local Commit

Use the provided subject when valid, or derive a commit message following [commit conventions](commit-conventions.md)
(including the `Co-authored-by` trailer unless the user explicitly omits it).
An explicit commit request authorizes composing and creating that scoped local commit without redundant confirmation unless scope or intent is ambiguous.

Use native quoting for the active shell (bash or PowerShell); for multiline bodies prefer `-F <message-file>` (removing the temporary file afterward) or multiple `-m` flags on a single line:

```sh
git commit -m "<type>(<scope>): <subject>" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

If any hook or commit fails, capture the error and stop; do not retry automatically, amend an earlier commit, or bypass hooks.
After success, verify the commit and worktree:

```sh
git --no-pager log -1 --format="%h %s"
git --no-pager show --stat --oneline HEAD
git --no-pager status --short
```

Verify the commit contains only approved changes. Leave any post-commit hook-generated changes uncommitted unless separately authorized.
For commit-only requests, finish here and report that no push or PR action was performed.

## 4. Push Only When Authorized

1. Verify `origin` (or the explicitly requested remote) targets the intended repository.
2. Inspect the remote branch tip and all outgoing commits (not just `HEAD`). If the remote branch is new, compare against the verified target base.
3. Confirm authorization covers this remote, branch, and outgoing history (including updating any open PR). Otherwise ask via `ask_user`.
4. Push with normal pre-push hooks (do not chain commit and push in a way that skips intervening checks, and do not pass `-u` / `--set-upstream` unless setting or changing upstream tracking is explicitly approved):

   ```sh
   git push origin "<approved-feature-branch>"
   ```

5. Verify the remote branch tip matches the intended local commit. If push fails, preserve the local commit, report the failure, and stop (rejection never authorizes pull/rebase, force-push, or credential changes).

## Identity And Credential Failures

Git author identity and push credentials are separate; diagnose only the failing layer:

- Check host vs. WSL/container config when author identity fails: `git config --show-origin --get-regexp "^user\.(name|email)$"`.
- For an account mismatch, compare `gh api user --jq .login` with the account named in Git's denial.
- Never request or print tokens, run `gh auth` without an explicit troubleshooting request, or mutate persistent credential config.
- Only with explicit authorization for a command-scoped credential helper override:

  ```sh
  git -c credential.helper= -c credential.helper="!gh auth git-credential" push origin "<approved-feature-branch>"
  ```

## Result

Report included/excluded files, checks run, local commit hash, push status and remote, plus PR URL only if a separately authorized PR operation ran.
