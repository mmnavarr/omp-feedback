# omp-feedback

**Close the loop on coding-agent friction.**

[![CI](https://github.com/mmnavarr/omp-feedback/actions/workflows/ci.yml/badge.svg)](https://github.com/mmnavarr/omp-feedback/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/mmnavarr/omp-feedback)](LICENSE)
[![omp](https://img.shields.io/badge/omp-plugin-blue)](https://omp.sh)

Coding agents hit the same friction all week — slow build loops, broken MCP servers, expired auth, stale `AGENTS.md` rules, flaky tools — and quietly work around it. You never hear about it unless you dig through transcripts.

`omp-feedback` is a lightweight, zero-dependency [omp](https://omp.sh) plugin that turns that friction into a continuous improvement loop:

- **Agent self-reports (`harness_feedback`):** agents log genuine harness, tooling, env, or doc friction with concrete evidence and a suggested fix.
- **Passive anomaly detection:** automatically logs slow `bash`/`eval` calls (≥30s), tool thrash bursts (3+ errors in 5m), model retry fallbacks, disabled credentials, and auto-compaction events — and nudges the agent to explain the root cause.
- **One-line manual capture (`/feedback`):** drop a note mid-session without breaking flow.
- **Actionable retrospectives (`/retro`):** instant zero-token deterministic breakdown, or `/retro --deep` for AI root-cause clustering and concrete proposed fixes.

Everything stays local in a single append-only JSONL file (`~/.omp/feedback/feedback.jsonl`). No telemetry, no external services.

```mermaid
flowchart LR
    agent["Agent<br/>harness_feedback"] --> log[("~/.omp/feedback/<br/>feedback.jsonl")]
    hooks["Passive hooks<br/>slow · thrash · fallbacks"] --> log
    hooks -. "rate-limited nudge" .-> agent
    you["You<br/>/feedback"] --> log
    log --> retro["/retro<br/>instant summary"]
    log --> deep["/retro --deep<br/>root causes + proposed fixes"]
    deep -. "with your approval" .-> fixes["AGENTS.md · skills · hooks · omp config"]
```

## Install

Install through omp's plugin manager:

```sh
omp plugin install github:mmnavarr/omp-feedback
```

Or clone directly into your extensions directory:

```sh
git clone https://github.com/mmnavarr/omp-feedback ~/.omp/agent/extensions/omp-feedback
```

Start a new omp session (or run `/new`). You now have the `harness_feedback` tool, `/feedback`, and `/retro`.

### Optional: teach agents to report proactively

Passive nudges already fire automatically when a tool thrashes or runs slowly. To have agents also report non-anomaly friction (like stale `AGENTS.md` instructions, outdated skills, or broken MCPs), add one line to `~/.omp/agent/RULES.md` (or your repo's `AGENTS.md`):

```markdown
- When you hit genuine harness or workflow friction—tool/API traps, broken local services/auth/MCP, stale or missing AGENTS.md/skill guidance, unexpected slowdowns, or a workaround you had to invent—call `harness_feedback` once with the root cause and a concrete fix (never for ordinary app/test bugs you are fixing).
```

## Usage

### 1. Review what slowed you down: `/retro`

Run `/retro` at the end of the day or week for an instant, zero-token report grouped and ranked by frequency and severity:

```text
/retro                       # last 7 days, current project (falls back to all if empty)
/retro 14 --all              # last 14 days across all projects
/retro --source=agent        # filter to agent | user | auto
/retro 14 --all --deep       # AI synthesis: signal audit, root-cause clusters, proposed edits
```

Example deterministic output:

```markdown
# Harness Retro — last 7d (my-app)

**14 entries** across **6 session(s)** and **1 project(s)** — agent: **5**, user: **2**, auto: **7**

| Category | Total | High | Agent | User | Auto |
|---|---:|---:|---:|---:|---:|
| `slow_loop` | 6 | 2 | 1 | 1 | 4 |
| `docs_skill_gap` | 4 | 0 | 3 | 1 | 0 |
| `env_infra` | 2 | 1 | 1 | 0 | 1 |
| `tool_friction` | 2 | 0 | 0 | 0 | 2 |

## User-flagged (`/feedback`)
- **[high] `slow_loop`**: bun test hangs 45s when local postgres container is asleep _(my-app)_ `[a1b2c3d4]`

## Agent-flagged (`harness_feedback`)
- **[med] `docs_skill_gap`** **×3**: AGENTS.md still references old `pnpm check` command instead of `bun run check` _(my-app)_ `[a1b2c3d4,e5f6a7b8]`
  - Evidence: `pnpm check` failed with command not found; package.json defines `bun run check`
  - Suggestion: Update AGENTS.md Gates section to list `bun run check`

## Auto-detected anomalies
- **[high] `slow_loop`** **×2**: Slow bash call (62.4s): bun test packages/api _(my-app)_ `[a1b2c3d4]`
```

Add `--deep` (`/retro --deep` or `/retro 14 --all --deep`) to hand the log to your agent. It will:

1. Cross-check session tool stats with omp's built-in `archive.stats` / `archive.calls` when helpful.
2. Audit `agent` entries for signal vs. noise.
3. Rank the **top 3–5 highest-leverage fixes** by `frequency × time lost`.
4. Propose concrete `AGENTS.md`, skill, hook, config, or issue changes — **propose-only**, never editing files until you approve.

### 2. Drop a quick note yourself: `/feedback`

```text
/feedback slow bun test hangs when redis isn't running
/feedback docs --high AGENTS.md still documents the deleted migrate script
/feedback --high env local MCP server needs OAuth refresh every morning
/feedback                     # opens an interactive prompt in the TUI
```

Category and severity flags (`--high`, `--med`, `--low`) can appear in either order before the note. Default category is `tool_friction`; default severity is `med`.

### 3. Agent self-reports & passive detection

You don't need to do anything for these — they run automatically in every session (including subagents, with isolated per-session state):

- **`harness_feedback` tool:** accepts `{ category, severity, summary, evidence, suggestion }`. Deduplicates repeated reports within a session and caps at 8 reports/session so agents stay high-signal.
- **Slow calls:** logs `bash` or `eval` calls taking ≥30s (`high` severity at ≥55s).
- **Thrash bursts:** logs when the same tool errors 3+ times within 5 minutes (5m cooldown per tool). Filters out benign exit-code-1 noise from `grep`, `rg`, `diff`, and `cmp`.
- **Reliability signals:** logs `retry_fallback_applied`, `credential_disabled`, and `auto_compaction_end` events.
- **In-context nudges:** when a thrash burst or slow call happens, appends a short `[harness-feedback]` note to `tool_result` (max once every 3 minutes) asking the agent to log the root cause if it's genuine harness friction.

## Categories

| Category | `/feedback` aliases | Use for |
|---|---|---|
| `tool_friction` | `tool` | Tool/API traps, repeated command failures, confusing flags |
| `slow_loop` | `slow`, `perf` | Unexpectedly slow builds, tests, hooks, or tool calls |
| `env_infra` | `env`, `infra` | Broken local services, expired auth/credentials, flaky MCPs |
| `docs_skill_gap` | `docs`, `skill` | Stale or missing `AGENTS.md` rules, skills, or repo docs |
| `harness_bug` | `bug`, `harness` | omp harness bugs, model fallbacks, failed compactions |

## Configuration

All settings are optional environment variables read by the omp process:

| Variable | Default | Description |
|---|---|---|
| `OMP_FEEDBACK_FILE` | `~/.omp/feedback/feedback.jsonl` | Path to the JSONL feedback log |
| `OMP_FEEDBACK_SLOW_MS` | `30000` | Duration threshold (ms) for slow `bash`/`eval` detection |
| `OMP_FEEDBACK_MAX_PER_SESSION` | `8` | Max `harness_feedback` tool calls per session |
| `OMP_FEEDBACK_NUDGE_COOLDOWN_MS` | `180000` | Minimum interval (ms) between passive friction nudges (`0` for no cooldown) |
| `OMP_FEEDBACK_NUDGE` | `true` | Set to `0` or `false` to disable in-context nudges while keeping passive logging |

## Storage & inspection

Records are newline-delimited JSON in `~/.omp/feedback/feedback.jsonl` (and mirrored as `omp-feedback` custom entries in the session transcript). Each line contains:

```json
{
  "id": "fb_m8k2p9a3f",
  "ts": "2026-12-01T15:04:05.000Z",
  "source": "agent",
  "category": "docs_skill_gap",
  "severity": "med",
  "summary": "AGENTS.md references removed pnpm script",
  "evidence": "pnpm check -> command not found; package.json uses bun run check",
  "suggestion": "Replace pnpm check with bun run check in AGENTS.md",
  "sessionId": "...",
  "project": "/path/to/repo",
  "branch": "main",
  "model": "anthropic/claude-sonnet-4-6",
  "agent": "main"
}
```

Inspect directly with `jq` anytime:

```sh
jq -r '[.ts[0:10], .source, .severity, .category, .summary] | @tsv' ~/.omp/feedback/feedback.jsonl | tail -n 20
```

## Development

```sh
git clone https://github.com/mmnavarr/omp-feedback
cd omp-feedback
bun install
bun run check        # typecheck + tests
omp plugin link .    # link local checkout into omp for live testing
```

## License

[MIT](LICENSE) © 2026 Malcolm Navarro
