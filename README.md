# hstack

[한국어](README.ko.md)

## 1. Overview

`hstack` is a Korean-native governance plugin for Antigravity CLI and Claude Code. It verifies completion reports against actual file and command records, coordinates preflight review and independent audit, automates context offloading, and runs `ham-mode` planning and cross-host handoffs. The runtime under `scripts/` targets Node.js 18+ ESM with zero external npm dependencies.

## 2. Components

| Category | Count | Paths and Roles |
| --- | --- | --- |
| Rules | 1 | `rules/AGENTS.md` (Korean thinking, UI text, response, and completion-verification rules) |
| Hook events | Antigravity 4 / Claude Code 4 | Antigravity `hooks.json` (`PreInvocation`, `PreToolUse`, `PostInvocation`, `Stop`), Claude Code `.claude-plugin/hooks.json` (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`) |
| MCP tools | 2 | `scripts/mcp/server.mjs` (`verify_completion`, `manage_handoff`) |
| Agents | 3 | `hstack-auditor` (read-only independent audit), `hstack-challenger` (adversarial preflight review), `hstack-worker` (isolated worker) |
| Skills | 2 | `skills/preflight/SKILL.md`, `skills/handoff/SKILL.md` |

## 3. Single-Turn Execution Flow

```mermaid
flowchart TD
    A["Turn Start (PreInvocation / UserPromptSubmit): Record turn baseline fingerprint"] --> B["PreToolUse Gate: Record verification tree snapshot and check circuit breaker"]
    B --> C["Tool Execution (no PostToolUse hook overhead)"]
    C --> D["PostInvocation: Language guard"]
    D --> E["Stop Hook & verify_completion: Match verified tree receipt or block up to 3 times"]
```

## 3.1 Turn Baseline, Tree Receipt, and Known Limitations

- **Turn-start baseline**: Antigravity records or replaces the baseline fingerprint on `PreInvocation` (`invocationNum === 0`) when the last `USER_INPUT` step index advances. Claude Code replaces the baseline on `UserPromptSubmit` unless the prompt starts with `<task-notification>`.
- **Receipt binding**: `PreToolUse` records a worktree fingerprint keyed by `(conversationId, toolUseId)` on Claude or `(conversationId, stepIdx)` on Antigravity for verification commands. `verify_completion` issues a receipt only when the current worktree matches that recorded tree, and rejects mismatches under `R6`.
- **Stop judgment**: `Stop` evaluates Antigravity subagent workers against the root baseline without clearing the baseline or applying the block cap, keeps the baseline and resets its block count to 0 when hitting the 3-block cap during non-idle stops, releases idle stops with a warning after 3 blocks while clearing the baseline, and cleans up per-conversation object directories when clearing or replacing a baseline.
- **Known limitations**:
  - Headless `--json-schema` runs are not gated.
  - Changes inside nested git submodules are not detected in the worktree fingerprint.
  - `verify_completion` rejects issuing a receipt if verification commands modify git-tracked files.
  - Abandoned conversation `git-objects/<sha>/` directories remain until the next turn starts.
  - Worker Stop hooks are also judged against the root baseline, blocking workers that try to exit with unverified changes.
  - Antigravity parents do not automatically treat worker messages as worker completion; a parent closing via `verify_completion` directly must cite inspected modified files, whereas parent verification is not needed once the worker obtains a receipt for the current worktree.

## 4. Roles and Relationship of the 3 Skills

1. `preflight` removes leading assumptions before design or refactor work and gates execution through `hstack-challenger` counterarguments and user voting.
2. `ham-mode` splits approved edits into a quark, assigns tier `T1`, `T2`, or `T3`, and runs unit verification, scope audit, and convergence verdicts to completion.
3. `handoff` stores and restores verified facts and remaining tasks under `~/.hstack/handoffs/<workspaceKey>` for intentional pauses, cross-host switches, linked worktrees, and worker delegation.

## 5. Autonomous Context Control

Within a single session, hooks handle context growth without asking the user to run `/compact` or start a new session.

1. **Single-snapshot token accounting** tracks effective context (`input + cacheCreation + cacheRead`), dynamic growth from the first planner step (`dynamicContextTokens`), and non-cached input (`input + cacheCreation`), resetting immediately on a `/compact` boundary.
2. **Save-before-claim auto-checkpoint** writes `auto-checkpoint.json` with `dirtyFiles` capped at 200 entries on context pressure, thrashing, or gate warnings, and announces an update only after disk persistence succeeds. Symlinks, corrupt JSON, and mismatched workspace keys fail closed.
3. **Proactive offload and persistent mandatory delegation** inject `research` or `hstack-worker` delegation guidance on heavy multi-part prompts, and block non-exempt write tools and mutating shell commands on confirmed thrashing turns until an isolated worker call is recorded.

## 6. Glossary

| Term | Meaning | Canonical Location |
| --- | --- | --- |
| Completion Verification Gate | Mechanism where the `verify_completion` MCP tool and Stop hook match reports against recorded evidence | `scripts/governance/decide-gate.mjs`, `scripts/stop.mjs` |
| Independent Audit | Read-only review by `hstack-auditor` for high-risk (`TIER_0`, `TIER_1`) changes | `agents/hstack-auditor.md` |
| Preflight Review | Pre-edit premise falsification by `hstack-challenger` | `skills/preflight/SKILL.md` |
| Circuit Breaker | PreToolUse block preventing safeguard-removal edits and post-redesign-recommendation edits | `scripts/pre-tool-gate.mjs` |
| Isolated Worker | `hstack-worker` executing implementation and verification solely from a handoff packet | `agents/hstack-worker.md` |
| Handoff Snapshot | Explicit handoff record stored under `~/.hstack/handoffs/<workspaceKey>` | `scripts/governance/handoff-store.mjs` |
| Auto-Checkpoint | `auto-checkpoint.json` updated automatically by hooks without user intervention | Same file |
| Proactive Offload | Injection of isolated delegation instructions on heavy composite prompts | `scripts/prompt-router.mjs` |
| Mandatory Delegation | Blocking direct writes on confirmed thrashing turns until delegated to an isolated worker | `scripts/pre-tool-gate.mjs` |
| Quark | Bundle of goal, constraints, assumptions, and write units passed to `ham_plan` | `scripts/ham/plan.mjs` |
| Write Unit | Single task scoped by `writeScope` inside a quark | Same file |
| Tier | `T1`, `T2`, or `T3` execution level selected by `decideTier` | Same file |

## 7. Setup, Diagnostics, and Tests

```sh
# Sync plugin to both hosts (Antigravity + Claude Code cache)
node scripts/setup.mjs setup

# Static diagnostics (D1~D11) + live end-to-end checks (L1~L4)
node scripts/setup.mjs doctor --live

# 3-tier test suite (fast / full / fault)
node test/tiers.mjs fast
node test/tiers.mjs full
node test/tiers.mjs fault
```
