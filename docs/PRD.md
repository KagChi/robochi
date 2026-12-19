# Robochi — Product Requirements Document (PRD)

Version: 0.2 (Claude harness integration)
Status: draft / living document
Owner: kagchi
Repository: `/Volumes/SSD/Projects/@kagchi/robochi`

## 1. Summary

Robochi is a self-hosted GitHub worker that turns `@robochi` mentions on issues
into implemented pull requests, using **Claude Code (the Claude harness)** as
the coding agent, one git worktree per task, and a small Bun/TypeScript worker
for GitHub polling, state, verification and delivery.

## 2. Goals

- G1 — Handle an issue end-to-end: mention → worktree → agent run → verify →
  commit → push → PR → notify, without a human in the loop.
- G2 — Use the **Claude Code harness** as the default agent backend (its own
  tools: Read/Write/Edit/Glob/Grep/Bash), not a bespoke tool loop.
- G3 — Be **concurrency-safe**: multiple tasks and multiple workers at once,
  no duplicate comments/PRs, one branch per task.
- G4 — Keep the OpenAI tool loop working (`AGENT_HARNESS=openai`) as a fallback.
- G5 — Zero extra infrastructure: Bun + SQLite + `claude` CLI in a container.

Non-goals (v1): multi-repo per worker, a web UI, forks/PR review automation
(only issue mentions), multi-cloud VM fleets, hosted SaaS.

## 3. Personas & user stories

- **Maintainer (kagchi)** — says `@robochi implement X` on an issue; expects a
  PR that compiles and passes checks, or a clear failure comment.
- **Contributor** — asks `@robochi` a question about an issue; expects a direct
  answer without a worktree being created.
- **Operator** — deploys `docker-compose up`, sets `GH_TOKEN`,
  `GH_REPO`, `ANTHROPIC_API_KEY` (or `CLAUDE_CODE_OAUTH_TOKEN`), reads logs.

Stories:
1. As a maintainer, I can mention the bot with an implementation request and
   get a PR that closes the issue.
2. As a maintainer, I can ask a question and get an answer in the issue thread.
3. As a maintainer, I can add a follow-up mention on the same issue and have
   the same worktree/branch updated (push → existing PR updates).
4. As an operator, I can switch the agent backend with one env var.
5. As an operator, I can cap runtime and cost (`CLAUDE_TIMEOUT_MS`,
   `CLAUDE_MODEL`, `AGENT_MAX_TURNS`).

## 4. Functional requirements

### 4.1 Ingest
- FR-1 Poll all open non-PR issues on `GH_REPO` every `POLL_INTERVAL` ms.
- FR-2 Detect `@<bot-login>` mentions (case-insensitive, word-boundary) in
  comments; ignore the bot's own comments; enqueue each comment once
  (`comment_requests` PK = comment id).
- FR-3 Process `pending` rows on every poll (crash recovery).

### 4.2 Triage
- FR-4 `classifyIntent` → `work_on_it` | `general_question`.
  Explicit request verbs short-circuit to `work_on_it` without an LLM call.
- FR-5 `general_question` → answer with repo context (README, tree, language)
  and post as an issue comment, mark `completed`.
- FR-6 Assistant calls are made through the same harness (`claude -p` with
  `--tools ""`) when `AGENT_HARNESS=claude`.

### 4.3 Worktree + branch per task
- FR-7 New issue → `git worktree add -b feat/robochi/<slug>-<ts>
  <WORKTREE_BASE_PATH>/issue-<n>-<ts> origin/<default-branch>`.
- FR-8 Follow-up mention on an issue with an existing active worktree → reuse
  it (same branch, same directory), mode `fix`.
- FR-9 Path safety: reject absolute paths, `..`, `.git`, `node_modules`,
  symlink escapes (existing `WorktreeService` guards).

### 4.4 Agent run (Claude harness)
- FR-10 `ClaudeHarnessService.run()` executes
  `claude -p <prompt> --output-format json --no-session-persistence
  --permission-mode <CLAUDE_PERMISSION_MODE> [--model <CLAUDE_MODEL>]`
  with `cwd` = worktree directory.
- FR-11 Prompt contains: role/rules (no git writes, stay in worktree, verify,
  finish with summary), repo context, issue title/body, work request, mode,
  current plan, verify commands, last verification error (for `fix` mode),
  runtime profile, repo tree.
- FR-12 Parse the JSON result: success → `{ plan: result, verifyCommands }`;
  `is_error`/non-success subtype → throw with the CLI's `result`/`api_error`.
- FR-13 Timeout (`CLAUDE_TIMEOUT_MS`, default 30 min) kills the CLI and fails
  the cycle; env forwarded: `PATH/HOME`, `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`,
  `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, `TERM/LANG/TMPDIR`, …
- FR-14 Backend selection: `AGENT_HARNESS=claude` (default) →
  `ClaudeHarnessService`; `AGENT_HARNESS=openai` → legacy
  `RepositoryAgentService` + `AIService` (requires `AI_*`).

### 4.5 Verification & self-heal
- FR-15 Run `verifyCommands` (stored, else runtime profile defaults:
  `bun run type-check|check|lint|test|build`, `go test ./...`,
  `./mvnw test`, `./gradlew test`, `make test|check|lint|build`).
- FR-16 On failure, re-run the agent in `fix` mode with the error output, up to
  3 attempts, before failing the cycle.
- FR-17 Runtime profile must be `supported` (bun/JS-TS, Go, Java w/ wrapper,
  Make; Rust/Python currently unsupported) before implementing.

### 4.6 Delivery
- FR-18 `git add -A`, commit `feat: implement solution for issue #<n>` (if
  changes), `git push -u origin <branch>`.
- FR-19 Find existing or create PR to the default branch with body:
  Summary, What changed (plan), Verification commands, `Closes #<n>`.
- FR-20 Post an idempotent success comment with watermark
  `<!-- robochi:worktree:<id>:final -->`; failure comment after
  `MAX_RETRY_CYCLES` with `${failure}` watermark.
- FR-21 Cleanup: if the PR is merged, `git worktree remove --force` + delete DB
  row.

## 5. Non-functional requirements

- NFR-1 TypeScript strict, `bun run type-check`, `bun run check` (Biome),
  `bun test` all green.
- NFR-2 Worker is stateless besides SQLite + worktrees on disk; safe to
  restart at any point.
- NFR-3 Logs via Pino; costs/turns of each Claude turn logged
  (`turns=`, `cost=`).
- NFR-4 Docker image contains Bun, git, `claude` CLI (v2.x), Go, JDK.
- NFR-5 No secrets in prompts; tokens come from env only; `gh`/git credentials
  are kept in `~/.git-credentials` (entrypoint), agent env is allow-listed.

## 6. Architecture

```
apps/worker/src/
  index.ts                 poll loop, per-comment dispatch, retry/cleanup timers
  config.ts                zod config (harness selection, timeouts, limits)
  github.ts                Octokit wrapper (issues, comments, PRs, repo context)
  services/
    processor.ts           state machine: worktree → agent → verify → deliver
    agent.ts               AgentRunner interface + OpenAI tool-loop backend
    claude-harness.ts      Claude Code CLI backend + AssistantService (Q&A/intent)
    ai.ts                  OpenAI backend (AIService, AssistantService types)
    worktree.ts            git worktree/branch, safe file ops, verify, push, cleanup
    runtime-profile.ts     detect stack + default verify commands
    git-identity.ts        set bot committer name/email
    mentions.ts            @mention matcher
packages/core/src/
  database.ts              SQLite (worktrees, comment_requests, processing_logs)
```

## 7. Config reference

| Env | Default | Meaning |
|---|---|---|
| `GH_TOKEN` | — | bot token (required) |
| `GH_REPO` | — | `owner/repo` (required) |
| `POLL_INTERVAL` | 30000 | poll ms |
| `AGENT_HARNESS` | `claude` | `claude` \| `openai` |
| `CLAUDE_BIN` | `claude` | claude CLI path |
| `CLAUDE_MODEL` | — | alias/full name passed to `--model` |
| `CLAUDE_PERMISSION_MODE` | `bypassPermissions` | `--permission-mode` |
| `CLAUDE_TIMEOUT_MS` | 1800000 | per-run wall clock |
| `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_BASE_URL` | — | Claude auth |
| `AI_API_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | — | only for `AGENT_HARNESS=openai` |
| `WORKTREE_BASE_PATH`, `REPO_PATH`, `DATABASE_URL` | `/worktrees`, `./repo`, Neon Postgres | storage |
| `AGENT_MAX_TURNS` | 50 | OpenAI loop cap |
| `MAX_RETRY_CYCLES` | 3 | cycle failures before terminal |
| `RETRY_INTERVAL_MS` | 300000 | retry sweep cadence |
| `COMMAND_TIMEOUT_MS` | 600000 | verify command timeout |

## 8. Milestones

- **M0 — done (this change)**: Claude harness backend (coding + Q&A + intent),
  config switch, JSON result parsing, timeout/error handling, unit tests,
  Docker image installs `claude`, docs.
- **M1**: watermark dedupe for evidence/comments parity with robobun
  (`<!-- robochi:... -->` everywhere), PR-label automation (`claude` label on
  bot PRs), stale-branch cleanup (90d), `@robochi` label lifecycle.
- **M2**: issue-triage automation (dedupe/find-issues with 3-day veto and 👎
  off-switch), per-worktree "Comment Cop"-style hygiene checks.
- **M3**: multi-worker locking (DB lease on worktree rows), `/robochi` slash
  verbs, PR review follow-ups (`@robochi` on review comments).
- **M4**: optional fleet mode — per-worker container, shared DB, VM pool like
  robobun's self-tagging agents.

## 9. Success metrics

- % mentions answered without human intervention.
- % PRs merged / closed as stale (quality signal).
- Median time mention → PR; cost per PR (from Claude `total_cost_usd`).
- Duplicate comments/PRs per incident: 0.
- Verification pass rate on first attempt; self-heal success rate.

## 10. Risks & mitigations

| Risk | Mitigation |
|---|---|
| Agent runs `git push` / escapes worktree | prompt rule + worker-owned git; container isolation |
| Claude CLI not authenticated in container | entrypoint check + explicit error surfaced from JSON `result` |
| Prompt injection from issue/repo text | same risk as robobun agents; human review of PR + verification gate; keep secrets out of prompt |
| Long runs / runaway cost | `CLAUDE_TIMEOUT_MS`, `--model`, Claude `--max-budget-usd` (future option) |
| Duplicate work after crash | DB states + comment watermarks (idempotent notifications) |

## 11. Acceptance criteria (M0)

- [x] `AGENT_HARNESS=claude` runs the coding agent with `claude -p` in the
      worktree and returns `{ plan, verifyCommands }` from the JSON result.
- [x] `classifyIntent` / `answerQuestion` work through Claude when no OpenAI
      key is configured.
- [x] `AGENT_HARNESS=openai` still works with `AI_*` env vars (existing tests).
- [x] `bun run type-check`, `bun run check`, `bun test` (30 tests) pass.
- [x] Docker image installs the `claude` CLI; compose passes the new env vars.
- [x] Docs updated (`AGENTS.md`, `docs/CONCEPT.md`, `docs/PRD.md`, `docs/RESEARCH.md`).
