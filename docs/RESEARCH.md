# Research notes — robobun & Anthropic-style branching

Collected while designing robochi (2026-12-19). Sources listed at the bottom.

## 1. Robobun (oven-sh/bun)

**What it is**: three things wearing one name.
1. A GitHub bot account `robobun` (signs release commits, posts CI status,
   opens PRs).
2. A fleet of cloud VMs (AWS EC2, Azure, macOS "tart", local docker), all
   tagged `robobun=true`, `robobun2=true`.
3. ~5,000 lines of plain `.mjs` / `.ts` glue (`scripts/agent.mjs`,
   `scripts/machine.mjs`, `.buildkite/ci.mjs`) — no SaaS orchestrator, no
   Terraform, no Kubernetes, and it runs on stock Node.js (it must bootstrap
   before a Bun binary exists).

**Design highlights worth copying**

- **Tiny cloud interface**: `Cloud = { name, createMachine(options) }`;
  `Machine = { spawn, spawnSafe, upload, attach, snapshot, close, [asyncDispose] }`.
  Orchestration never branches on the provider.
- **Matrix as config**: `.buildkite/ci.mjs` holds `buildPlatforms` array (15
  rows: os/arch/distro/features); adding a platform = adding a row. Helpers
  (`getCppAgent`, `getZigAgent`, `getLinkBunAgent`, `getTestAgent`) compute
  agent tags per row. Parallelism = 2 macOS / 20 Linux.
- **Self-tagging agents**: each VM reads its cloud metadata (IMDS) at boot,
  advertises `os/arch/distro/release-tier/ephemeral/cloud` tags to Buildkite.
  Ephemeral runners use `--acquire-job <uuid>` + `--disconnect-after-job`, a
  shallow clone, then die. Long-lived agents keep git mirrors cached.
- **Watermark idempotency**: the bot's CI status comment carries
  `<!-- generated-comment -->`, so it can find and edit it in place; Claude
  workflows use `<!-- dedupe-bot:marker -->`, `<!-- find-issues-bot:marker -->`.
  One HTML comment = an idempotency key.
- **Three-day human veto** (auto-close duplicates, daily 09:00 UTC):
  skip if the duplicate comment is < 72h old, skip if any human replied after
  it, skip if the bot's comment has a 👎. Anyone can stop the bot with a
  reaction — the cheapest possible off-switch.
- **macOS release tiers**: `latest` (>=26), `previous` (>=14), `oldest` —
  agents self-classify; pipeline targets tiers instead of hard-coded versions.

**GitHub workflows in `oven-sh/bun/.github/workflows`** (all small, readable):
- `auto-label-claude-prs.yml` — PR by `robobun` or body contains
  "🤖 Generated with" → label `claude`.
- `close-stale-robobun-prs.yml` — daily, closes `robobun` PRs untouched for 90
  days.
- `comment-cop.yml` — scans `claude`-labelled PR diffs for multi-line code
  comments and asks to delete them (skips `SAFETY:` blocks).
- `on-slop.yml` — label `slop` closes+rewrites a PR with a canned explanation.
- `close-linked-issues.yml` (46 KB) — issue-linking automation.
- `CLAUDE.md` in `.github/workflows` documents the CI workflow maintenance for
  agents.

**Takeaways for robochi**: single bot identity; idempotent watermark comments;
cheap human veto; small glue over heavy infra; self-describing config
(matrix) — and the "claude label" + hygiene checks are easy wins.

## 2. Anthropic — worktrees as the branching model

Claude Code docs (`code.claude.com/docs/en/worktrees`):

- `claude --worktree <name>` (or `-w`) creates a git worktree at
  `.claude/worktrees/<name>/` on a new branch `worktree-<name>`; run it again
  with another name for a parallel session; omitting the name generates one
  (`bright-running-fox`).
- Worktree = own working directory + branch, sharing the same repo history and
  remote. Add `.claude/worktrees/` to `.gitignore`.
- `.worktreeinclude` copies gitignored files (e.g. `.env`) into new worktrees.
- `EnterWorktree` / `ExitWorktree` tools let a session move between worktrees;
  paths outside `.claude/worktrees/` need approval.
- Subagent worktrees branch from the same base (`worktree.baseRef = "head"`
  makes them branch from HEAD instead of the default branch); the subagent
  keeps the parent's instruction files.
- Lifecycle: clean worktree → auto-removed; has changes/commits → prompt
  keep/remove; periodic sweep removes old agent worktrees (respecting
  `cleanupPeriodDays`), leaves anything with work/unpushed commits, respects
  `git worktree lock`.
- Non-git VCS: `WorktreeCreate` / `WorktreeRemove` hooks replace git logic.

**The pattern**: one agent session = one worktree = one branch; parallel work
never collides because file edits are isolated, and cleanup is rule-based.

## 3. How robochi applies both

| Robobun pattern | Robochi |
|---|---|
| bot account `robobun` | bot account = `GH_TOKEN` login (`@robochi`) |
| glue `.mjs` | `apps/worker` (Bun + TS + Octokit + SQLite) |
| watermark comments | `<!-- robochi:worktree:<id>:final|failure -->` |
| self-tagging / matrix | `runtime-profile.ts` detects stack → verify commands |
| human veto (👍/👎/reply) | follow-up mention resumes worktree; failure comment |
| worktree-per-session (Anthropic) | `feat/robochi/<slug>-<ts>` worktree per issue |
| Claude Code harness | `claude -p ... --output-format json` in the worktree cwd |
| CI-hygiene workflows | M1/M2 backlog: label bot PRs, stale PR closer, comment cop |

**Claude CLI facts verified locally** (v2.1.353):
`claude -p "<prompt>" --output-format json --tools "" --no-session-persistence`
prints a single JSON object: `{ type: "result", subtype: "success",
is_error: true|false, result: "<text>", api_error?, num_turns,
total_cost_usd, session_id, duration_ms, … }`. Without credentials it returns
`is_error: true, result: "Not logged in · Please run /login",
api_error: "no_credential"` (exit code 0). Flags available: `--model`,
`--permission-mode {acceptEdits,auto,bypassPermissions,manual,dontAsk,plan}`,
`--allowedTools/--disallowedTools`, `--tools`, `--append-system-prompt`,
`--max-budget-usd`, `--no-session-persistence`, `--json-schema`.

## Sources

- https://alexanderop.github.io/aiBlog/robobun/ — "Robobun: How Bun runs CI on
  ~5,000 lines of plain Node.js"
- https://github.com/robobun/robobun — bot account ("official helper for Bun")
- https://github.com/oven-sh/bun/tree/main/.github/workflows —
  `auto-label-claude-prs.yml`, `close-stale-robobun-prs.yml`, `comment-cop.yml`,
  `on-slop.yml`, `CLAUDE.md`
- https://code.claude.com/docs/en/worktrees — "Run parallel sessions with
  worktrees" (Anthropic, Claude Code docs)
