# Local Environment Gotchas

Non-obvious constraints for agents running in this Windows workspace.

## Worktrees and `node_modules`

- Run `npm ci` inside each new worktree (`Workspace: "share"` or `git worktree add`).
- Never link `node_modules` with `mklink /J` on Windows: worktree cleanup follows junctions and deletes the parent workspace's `node_modules`.
- When committing inside a fork worktree, include the one-line `git cherry-pick <sha>` (for the main workspace) or worktree path in the final summary so the user can build/run the new commit immediately.

## Windows Sandbox Boundaries

- Run `npm run check`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, and read-only `git` commands in the main repo inside the standard sandbox (`BypassSandbox: false`).
- Inside a git worktree, `.git` points to the parent repo outside the worktree sandbox, so all `git` commands (including `git status` and `git diff`) require `BypassSandbox: true`.
- Keep `BypassSandbox: true` limited to single, unchained commands that require host/network access: `git` write operations (`checkout`, `commit`, `merge`, `fetch`, `push`), `gh`, `npm ci` / `npm install`, `uv`, `npx.cmd -y modern-web-guidance@latest *`, `npm run smoke:live`, host-instance diagnostics (`curl` against a running tray server on `127.0.0.1:4173`, `Get-CimInstance Win32_Process`, `Get-NetTCPConnection`), `npm run test:vision`, and provisioned Vision venv Python commands (`%LOCALAPPDATA%\unified-marketplace-search\vision\venv\Scripts\python.exe`).

## Testing and Live Smoke Boundaries

- `npm test` is strictly offline and deterministic; `tests/setup.ts` blocks non-loopback `fetch` calls and real `patchright` browser launches.
- Run live marketplace checks via `npm run smoke:live` with `UMS_DATA_DIR` pointed at a temporary directory so user profiles and SQLite state stay untouched.
- A running server exposes `browserSessions` (`activeContext`, `mode`, `inUse`, `lastUsedAtMs`) and `logPath` on `GET /api/health` and tees logs to `%LOCALAPPDATA%\unified-marketplace-search\logs\server.log`.
- Place temporary `npx tsx` or `patchright` diagnostic scripts that import workspace packages (`patchright`, `src/...`) under the gitignored `.scratch/` directory at the repo root instead of inline PowerShell `-e` strings so Node resolves workspace `node_modules` cleanly.
- Launch headless Chrome UI probes via `patchright` with `{ channel: 'chrome', headless: true }` and `BypassSandbox: true` (bundled `chrome-headless-shell` is not installed).
- Run `npm run format` then `npm run check` after multi-file edits (`npm run check` already runs `lint`, `typecheck`, `test`, and `build`, so do not run `npm test` or `npm run build` separately alongside it), and `npm run format:vision` after Python edits in `vision_sidecar/` to avoid Ruff round-trips.

## Subagent Reviews

- Default read-only diff reviewers (such as `/code-review` subagents) to `Model: "flash"` to avoid `429 RESOURCE_EXHAUSTED` stalls when running parallel reviews.
- Read-only review subagents can run `npm run lint`, `npm run typecheck`, and read-only `git`; leave `npm test`, `npm run build`, and `npm run test:vision` / `npm run lint:vision` to the parent agent (Vite/Vitest writes to `node_modules/.vite-temp/` and `dist/`, which fails with `EPERM` in the read-only sandbox, and the vision scripts invoke the external venv).
- Inside a git worktree, read-only review subagents lack `BypassSandbox` and cannot run `git`; create `.scratch/` if missing, run `git add -N <new-files>` so untracked files appear in the diff, export via `git diff HEAD --no-color --output .scratch/review-diff.patch`, pass that path in their prompt, and delete `.scratch/review-diff.patch` after review.

