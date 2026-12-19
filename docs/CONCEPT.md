# Robochi — Concept

**Robochi** is a self-hosted, claude-powered repository worker: a bot account that
watches a GitHub repository, reacts to `@robochi <request>` mentions in issues, and
turns each request into a pull request. It is "your own robobun": the same ideas
that make Bun's `robobun` fleet effective, but a single Bun/TypeScript worker
driving the **Claude Code harness** instead of a custom OpenAI tool loop.

## 1. Why this exists

Robobun (oven-sh/bun) proved three things:

1. A **single bot identity** ("robobun") can own an enormous share of a repo's
   automation — CI status comments, issue triage, dedupe, stale PR hygiene — as
   long as every action is idempotent, reversible and cheap to veto.
2. The **glue is small** — a handful of `.mjs` scripts and a platform matrix
   array; no SaaS orchestrator, no Kubernetes. The bot account, the fleet and
   the scripts are the system.
3. **Human veto beats human review** for low-risk automation: a 3-day grace
   window, "any human reply", and one 👎 reaction were enough to make
   auto-closing duplicates safe.

Anthropic, on the other side, made **git worktrees the unit of isolation** for
parallel agent sessions: one worktree = one branch = one session, with a
predictable path (`.claude/worktrees/<name>`), a predictable branch
(`worktree-<name>`), and a lifecycle (clean → auto-remove; has work → keep/prompt).
That maps one-to-one onto a bot worker: **one issue mention → one worktree → one
branch → one PR → one review loop.**

Robochi combines the two ideas for a single repository:

| Idea | Source | Robochi implementation |
|---|---|---|
| Bot account + small glue | robobun | `apps/worker` (Bun monorepo, Octokit, SQLite) |
| Idempotency watermark in comments | robobun | `<!-- robochi:worktree:<id>:final/failure -->` markers |
| Human veto / grace windows | robobun | Retry cycles, failure notifications, "mention again to resume" |
| Worktree per task + branch per worktree | Anthropic (Claude Code worktrees) | `WorktreeService.createWorktree` → `feat/robochi/<slug>-<ts>` |
| Harness-first agent | Anthropic (Claude Code) | `ClaudeHarnessService` runs `claude -p` in the worktree |
| Fleet / parallel workers | robobun | stateless poll loop, multiple workers can run per repo (DB is the lock) |

## 2. Core loop

```
GitHub issue comment "@robochi implement X"
        │
        ▼
GitHubClient.pollIssues ──► detect mention ──► enqueue in SQLite
        │
        ▼
AssistantService.classifyIntent ──► general_question? → answer via Claude, done
        │ work_on_it
        ▼
WorktreeService.createWorktree(issue)
  └─ git worktree add -b feat/robochi/<slug>-<ts>  .worktrees/issue-<n>-<ts>
        │
        ▼
ClaudeHarnessService.run({ directory, issueTitle, issueBody, requestText, mode })
  └─ claude -p "<prompt with repo/issue/runtime context>" \
        --output-format json --permission-mode bypassPermissions --no-session-persistence
        │   (Claude Code uses its own Read/Write/Edit/Glob/Grep/Bash tools in cwd)
        ▼
WorktreeService.verifyWorktree(profile.defaultVerifyCommands)   # bun run check/test/build
  └─ fail → mode=fix → ClaudeHarness again with errorOutput (up to 3 attempts)
        │ pass
        ▼
WorktreeService.commitAndPush ──► GitHubClient.findOrCreatePullRequestForBranch
        │
        ▼
PR body (Summary / What changed / Verification / Closes #n) + watermark comment
```

Every externally visible action is keyed by a marker or the DB row, so a crash
or re-poll never duplicates a comment, PR or branch.

## 3. Non-negotiables

- **The worker owns git.** The agent is told never to commit/push/checkout; the
  worker stages, commits and pushes using the bot identity.
- **Isolation by worktree.** A task cannot collide with another task's files or
  branch; the only shared state is the repo object store and the DB.
- **The DB is the state machine.** `worktrees`, `comment_requests`,
  `processing_logs`; statuses drive retries and idempotency.
- **Small, auditable glue.** One Bun process, SQLite, Octokit, `claude` CLI.
- **Human veto first.** Every automated action is reversible: reply to resume,
  👎 to stop, close the PR to end.
