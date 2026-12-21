# Robochi on GitHub Actions

GitHub Actions replaces robobun's self-managed fleet (VM pool + Buildkite): the
runner is the machine, workflows are the scheduler, and the worker still owns
worktree → agent → verify → PR.

## Architecture: dispatcher + task VM

One workflow (`.github/workflows/robochi.yml`) plays two roles:

| Trigger | Role | What happens |
|---|---|---|
| `issue_comment` (`@robochi …`, OWNER/MEMBER/COLLABORATOR) | dispatcher | claims the mention in Postgres (`pending → dispatched`) and calls `POST …/actions/workflows/robochi.yml/dispatches` — one fresh VM per task |
| `workflow_dispatch` with `issue_number` (+ `comment_id`) | task VM | runs the worker (`RUN_ONCE=1`, `TARGET_ISSUE`, `TARGET_COMMENT_ID`): worktree → Claude harness → verify → push → PR |
| `schedule` (`*/5 * * * *`) | dispatcher loop | GitHub cron cannot run more often than every 5 minutes; the job instead keeps the worker polling every 30 seconds (`POLL_INTERVAL=30000`) for `LOOP_FOR_MS=17000000` (~4h43m), dispatching a task VM for every pending mention it finds |

So the effective cadence is **30 seconds** (the poll loop) with an instant
reaction to new comments (`issue_comment`), and every unit of work gets its own
ephemeral GitHub-hosted runner ("the bot creates its own VM").

State lives in Postgres (`DATABASE_URL`): `processed_comments.status` goes
`pending → dispatched → processing → completed | failed`, and
`claimCommentForDispatch()` is an atomic `UPDATE … WHERE status='pending'
RETURNING` so a comment is dispatched exactly once even when the comment
trigger and the poll loop race.

## How it maps to robobun

| robobun piece | GitHub Actions equivalent |
|---|---|
| VM fleet (AWS/Azure/tart/docker) | `runs-on: ubuntu-latest` (or self-hosted runners) |
| Buildkite job dispatch | `issue_comment` / `workflow_dispatch` / `schedule` |
| bot account | PAT / GitHub App token (`ROBOCHI_TOKEN` secret), `BOT_USERNAME` var |
| worktree + branch per task | same `WorktreeService` inside the job |
| watermark idempotency | same `<!-- robochi:worktree:<id>:final -->` comments |
| claude harness | `claude -p …` installed in a workflow step |
| concurrency (one job per VM) | `concurrency: robochi-<event>-<comment id or sweep>` |

## Setup (per watched repository)

1. Copy `.github/workflows/robochi.yml` into the repo.
2. Secrets (`Settings → Secrets and variables → Actions`):
   - `ROBOCHI_TOKEN` — PAT / GitHub App installation token of the bot user
     (`robochi`) with `contents: write`, `pull-requests: write`,
     `issues: write`, `actions: write` (dispatch), and `workflow` scope when
     creating the workflow file.
   - `ANTHROPIC_API_KEY` (or `CLAUDE_CODE_OAUTH_TOKEN`) — Claude auth.
   - `DATABASE_URL` — Postgres connection string (Neon), e.g.
     `postgresql://user:pass@host/db?sslmode=require`.
3. Variables (optional):
   - `ANTHROPIC_BASE_URL` — Anthropic-compatible gateway (e.g. a proxy that
     exposes `/v1/messages`).
   - `ROBOCHI_CLAUDE_MODEL` — model passed to `--model` / `ANTHROPIC_MODEL`.
   - `ROBOCHI_BOT_USERNAME` — bot login (default `robochi`).
4. Mention `@robochi …` in an issue comment, or run **Actions → Robochi → Run
   workflow** (with `issue_number` for a task run, empty for a dispatcher sweep).

## Bun 1.5 + AOT build

The workflow installs **Bun 1.5.0** and builds the worker with
`bun build ./src/index.ts --compile --aot --outfile ./dist/robochi-worker`
(`apps/worker/package.json` `build` script), then runs the compiled binary.
Bun 1.5's `--aot` compiles TypeScript to machine code ahead of time and embeds
it in the executable: no JIT, no TypeScript parse at startup, no Bun needed on
the runner to execute it (the job still installs Bun for the build + Claude
CLI). `bun compile` is the short form of `bun build --compile --aot`.

AOT builds are host-specific: build on the runner you deploy on (CI builds
linux-x64; the Docker builder stage uses `oven/bun:1.5`). Builds take longer
than JIT builds and nothing is cached between builds; untyped hot paths can be
slower than under the JIT.

## Why the workflow looks the way it does

- **`author_association` gate** — `issue_comment` workflows run with repo
  secrets; without the gate anyone could make the bot spend tokens. Only
  `OWNER`, `MEMBER`, `COLLABORATOR` pass.
- **`DISPATCH_MODE=1`** — the dispatcher only claims + dispatches; it never runs
  the agent itself.
- **`RUN_ONCE=1` + `TARGET_ISSUE` / `TARGET_COMMENT_ID`** — task VMs process
  exactly the dispatched comment and exit.
- **`BOT_USERNAME`** — `GITHUB_TOKEN` (and App tokens) cannot call `GET /user`,
  so `index.ts` skips `getAuthenticatedUser()` when `BOT_USERNAME` is set.
- **`timeout-minutes: 355`** — leaves headroom under GitHub's 6-hour job limit
  for the ~4h43m poll loop.
- **`actions: write`** — needed by the dispatcher to start task VMs.

## The agent's VM tools (create_vm / vm_status)

Every task already runs in a fresh GitHub-hosted container (`container: image:
oven/bun:1.5`). On top of that the agent can create **more** VMs on demand:

- `robochi-vm.yml` — a small workflow that dispatches a fresh container job
  (Bun 1.5, repository checked out) and runs one shell command. Add it next to
  `robochi.yml` in the watched repository.
- **Claude harness** gets the tools through a stdio MCP server
  (`apps/worker/src/services/vm-mcp-server.mjs`, attached with `--mcp-config`):
  `create_vm { command, label? }` dispatches `robochi-vm.yml`, and
  `vm_status { run_id? }` lists runs or returns one run's status + log tail.
- **OpenAI harness** gets the same two tools as native function tools
  (`apps/worker/src/services/ai.ts`, executed in `agent.ts` via
  `GitHubVmService`).

The agent prompt tells it: *use `create_vm` when you need a clean runtime or an
isolated environment for a command, then poll `vm_status` for the result.*

## PR titles written by the agent

The agent finishes with a `PR_TITLE: <conventional commit title>` line (Claude
harness) or a `pr_title` argument on `finish` (OpenAI harness). That title is
stored on the worktree (`worktrees.pr_title`) and used for the pull request;
`buildPullRequestTitle(issue)` is only the fallback when the agent omits it.

## Known limits

- **30-second polling is a long-lived job, not cron.** GitHub schedule cron is
  every 5 minutes minimum. Each scheduled run loops for `LOOP_FOR_MS`; the next
  scheduled run queues behind it (same `concurrency` group) and takes over when
  the loop exits, so the cadence is continuous with a brief gap between loops.
- **Actions minutes** — public repos are free; on a private repo the poll loop
  burns minutes continuously (use a self-hosted runner or shorten `LOOP_FOR_MS`).
- **API rate limits** — every 30 s the loop lists open issues + their comments;
  keep the repo small or raise `POLL_INTERVAL`.
- **State** — Postgres (`DATABASE_URL`) is the source of truth; without it
  dispatch claims and idempotency do not survive across VMs.
- **Secrets scope** — repository secrets belong to the target repo; a GitHub App
  token minted by `actions/create-github-app-token` is the cleanest way to
  scope the bot identity per repo.
- **Claude CLI install** — `@anthropic-ai/claude-code` via bun global install;
  needs network access to npm and to the model endpoint (or a proxy via
  `ANTHROPIC_BASE_URL`).
