# hstack

[한국어](README.ko.md)

## 1. Overview

`hstack` v2.0 is a Korean-native governance plugin for Antigravity CLI and Claude Code. It verifies completion reports against actual file and command records, coordinates preflight review and independent audit, automates context offloading, and runs `ham-mode` planning and cross-host handoffs. The runtime consists of 18 modules totaling 3,259 lines under `scripts/` with zero external npm dependencies.

## 2. Components

| Category | Count | Paths and Roles |
| --- | --- | --- |
| Rules | 1 | `rules/AGENTS.md` (Korean thinking, UI text, response, and completion-verification rules) |
| Hook events | Antigravity 5 / Claude Code 6 | Antigravity `hooks.json` (`PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`), Claude Code `.claude-plugin/hooks.json` (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`) |
| MCP tools | 3 | `scripts/mcp/server.mjs` (`verify_completion`, `manage_handoff`, `ham_plan`) |
| Agents | 3 | `hstack-auditor` (read-only independent audit), `hstack-challenger` (adversarial preflight review), `hstack-worker` (isolated worker) |
| Skills | 3 | `skills/preflight/SKILL.md`, `skills/ham-mode/SKILL.md`, `skills/handoff/SKILL.md` |

## 3. Single-Turn Execution Flow

```mermaid
flowchart TD
    A["Prompt Router (PreInvocation / UserPromptSubmit)"] --> B["PreToolUse Gate (Circuit Breaker / Mandatory Delegation)"]
    B --> C["Tool Execution and PostToolUse Logging"]
    C --> D["PostInvocation (Language Guard / HAM Receipt)"]
    D --> E["Stop Hook and Completion Verification Gate (verify_completion)"]
```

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
