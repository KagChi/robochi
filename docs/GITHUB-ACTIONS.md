# Robochi on GitHub Actions

GitHub Actions can replace robobun's self-managed "fleet" (VM pool + Buildkite)
for most repositories: the runner is the machine, `issue_comment` is the
scheduler, and the worker still owns worktree → agent → verify → PR.

## How it maps

| robobun piece | GitHub Actions equivalent |
|---|---|
| VM fleet (AWS/Azure/tart/docker) | `runs-on: ubuntu-latest` (or self-hosted runners) |
| Buildkite job dispatch | `on: issue_comment` / `workflow_dispatch` |
| bot account | GitHub App / PAT (`ROBOCHI_TOKEN` secret), `BOT_USERNAME` var |
| worktree + branch per task | same `WorktreeService` inside the job (`/tmp`-like workspace) |
| watermark idempotency | same `<!-- robochi:worktree:<id>:final -->` comments |
| claude harness | `claude -p …` installed in a workflow step |
| concurrency (one job per VM) | `concurrency: robochi-<issue_number>` |

## Setup (per watched repository)

1. Copy `.github/workflows/robochi.yml` into the repo (or call it via a
   reusable workflow).
2. Secrets (`Settings → Secrets and variables → Actions`):
   - `ROBOCHI_TOKEN` — PAT / GitHub App installation token of the bot user
     (`robochi`), with `contents: write`, `pull-requests: write`,
     `issues: write`. Needed because the bot identity cannot be `GITHUB_TOKEN`
     (it can't call `GET /user`, and comments would be `github-actions[bot]`).
   - `ANTHROPIC_API_KEY` (or `CLAUDE_CODE_OAUTH_TOKEN`) — Claude auth.
   - `DATABASE_URL` — Postgres connection string (Neon), e.g.
     `postgresql://user:pass@host/db?sslmode=require`.
3. Variables (optional):
   - `ANTHROPIC_BASE_URL` — Anthropic-compatible gateway (e.g. a proxy that
     exposes `/v1/messages`).
   - `ROBOCHI_CLAUDE_MODEL` — model passed to `--model` / `ANTHROPIC_MODEL`.
   - `ROBOCHI_BOT_USERNAME` — bot login (default `robochi`).
4. Mention `@robochi …` in an issue comment (author must be
   OWNER/MEMBER/COLLABORATOR), or run **Actions → Robochi → Run workflow** with
   an `issue_number`.

## Why the workflow looks the way it does

- **`author_association` gate** — `issue_comment` workflows run with repo
  secrets; without the gate anyone could make the bot spend tokens or run an
  agent against the repo. Only `OWNER`, `MEMBER`, `COLLABORATOR` pass.
- **`RUN_ONCE=1` + `TARGET_ISSUE` / `TARGET_COMMENT_ID`** — the worker
  normally polls forever; in Actions it processes exactly the triggering
  comment and exits (`apps/worker/src/config.ts`).
- **`BOT_USERNAME`** — `GITHUB_TOKEN` (and App tokens) cannot call `GET /user`,
  so `index.ts` skips `getAuthenticatedUser()` when `BOT_USERNAME` is set and
  derives the git identity from it.
- **`concurrency`** — serialises the same issue so two comments don't race on
  the same worktree; different issues run in parallel.
- **`timeout-minutes: 60`** — bounded cost; `CLAUDE_TIMEOUT_MS` bounds the
  agent turn inside it.

## Known limits (vs. the self-hosted worker)

- **Ephemeral state**: the worker keeps its state in Postgres (`DATABASE_URL`), so
  point every job at the same database (Neon) to keep worktree/comment state.
  Without it, idempotency therefore
  relies on scoping to `TARGET_COMMENT_ID`; a crash mid-run leaves the comment
  to be re-triggered manually. Follow-up mentions create a new worktree/branch
  instead of reusing the earlier one (persist the DB via `actions/cache` keyed
  by repo, or use `actions/upload-artifact`/`download-artifact`, if you need it).
- **Private repos** consume Actions minutes; a self-hosted runner (or a VM
  fleet) is cheaper for heavy use — the same workflow works on `runs-on: [self-hosted]`.
- **Secrets scope**: repository secrets belong to the target repo; a GitHub App
  token minted by `actions/create-github-app-token` is the cleanest way to
  scope the bot identity per repo.
- **Claude CLI install**: `@anthropic-ai/claude-code` via bun global install; on
  GitHub-hosted Ubuntu runners it needs network access to npm and to the model
  endpoint (or a proxy via `ANTHROPIC_BASE_URL`).
