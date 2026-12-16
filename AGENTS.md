## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`kt31229/unified-marketplace-search`) using the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role triage vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Before planning or editing domain behavior, UI controls, or terminology, check `GLOSSARY.md` and relevant ADRs in `docs/adr/` (flag or amend contradictions). See `docs/agents/domain.md`.

### Local environment

Before running git writes, `gh` commands, verifying changes, spawning review subagents, working in worktrees, or running live smoke checks on Windows, read `docs/agents/local-env.md`.

### Codebase search

Always scope `rg` searches to explicit subdirectories (e.g., `src`, `tests`, `vision_sidecar`, `docs`, `scripts`) rather than running `rg` across the repository root, which stalls in the Windows sandbox.

### Code review

Before running `/code-review`, include `CODING_STANDARDS.md` as a standards source.
