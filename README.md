# hstack

[한국어](README.ko.md)

## Overview

`hstack` is a lean, zero-dependency Korean-native governance plugin for Antigravity CLI and Claude Code (Node.js 18+ ESM). It verifies completion reports against actual file/command ledgers, binds `git write-tree` receipts to verified worktrees, enforces preflight review and independent audit on high-risk edits, shares cross-host handoff snapshots, and seals verified codebases via `.hstack/seal.json` (Tree-Hash Epoch Seal).

## Architecture

| Layer | Paths | Role |
| --- | --- | --- |
| Core | `scripts/core/{io,guard}.mjs`, `scripts/host/host.mjs` | Atomic I/O, symlink/lock guards, async process-group runner, Korean thought-to-discourse bridge (tacit intent recovery, adaptive format blueprints, human-prose & structure guard `proseMode`), dual-host normalization & 1-time MCP tokens |
| Governance | `scripts/governance/{constants,fact-ledger,tree-receipt,decide-gate,handoff-store,native-harness}.mjs` | Shell classifier, incremental transcript ledger, worktree fingerprints & GC, R1~R9 gate, shared handoff store, `genius-harness` bridge (1-hop RevertProof narrowing & dynamic timeout) |
| Hooks & Server | `scripts/{session-start,prompt-router,pre-tool-use,pre-tool-gate,post-invocation,stop,setup}.mjs`, `scripts/hooks/claude.mjs`, `scripts/mcp/server.mjs` | Antigravity 5 hooks, Claude Code 4 hooks (always-on `ham-mode` orchestration), MCP `verify_completion` / `manage_handoff` / `manage_squad` (alias `manage_ulw`), CLI `verify|relay|gc|handoff|loop2|squad|ham|ulw` |
| Convergence | `scripts/loop2/{scope,evaluator,runner}.mjs`, `.hstack/rules/*.json`, `.hstack/seal.json` | Tree-Hash Epoch Seal (0-worker instant `converged` when unchanged), declarative invariant rules, async Shadow Worktree verification (auto-driven by `ham-mode`) |
| Squad Engine | `scripts/ulw/{router,worktree,runners,library,engine}.mjs`, `skills/squad/SKILL.md` | 5-model Pareto-optimal routing, 4-runner isolated dispatch (Codex/Claude/Pi/Antigravity), bidirectional topology selector, Glob product-automaton write-scope verification, sibling worktrees & single serial merge queue, `genius-harness` verification, clean-slate repair, cross-family review, 2-stage lossless synthesis, template library |
| Agents & Skills | `agents/`, `.claude-plugin/agents/`, `skills/{ham-mode,squad}/SKILL.md`, `rules/AGENTS.md` | Always-on `ham-mode` + `squad` 2-skill architecture, read-only `ham-auditor` & `ham-challenger` (1x `research` pointers on Antigravity), unified isolated executor `ham-agent` |

## Usage

```sh
# Install from Claude Code marketplace
/plugin install hstack --marketplace 6b0ngdal/hstack

# Sync plugin to Antigravity + Claude Code caches
node scripts/setup.mjs setup

# Static diagnostics (D1~D12) + live end-to-end checks (L1~L5) + native & ULW doctor
node scripts/setup.mjs doctor --live

# 5-model squad delegation readiness & planning (--cli ham and --cli ulw aliases also supported)
node scripts/mcp/server.mjs --cli squad runners --cwd .
node scripts/mcp/server.mjs --cli squad plan --cwd . --spec spec.json

# Declarative rules check, seal verified tree, and run convergence check
node scripts/mcp/server.mjs --cli loop2 rules check --cwd .
node scripts/mcp/server.mjs --cli loop2 seal --cwd .
node scripts/mcp/server.mjs --cli loop2 run --cwd .

# High-density invariant, property-fuzzing, and fault test suites
node test/tiers.mjs fast && node test/tiers.mjs full && node test/tiers.mjs fault
```

## Always-On Mode & Prose Settings (`.hstack/config.json`)

- `"hamMode": "on"` (default): Automatically activates always-on `ham-mode` at `SessionStart` and every prompt to coordinate `ham-challenger` preflight review, `squad` 5-model delegation (or direct single-model execution), `ham-agent` handoff isolation, and `ham-auditor` seal/audit closure. Set `"off"` or `HSTACK_HAM_MODE=off` to disable.
- `"proseMode": "advisory"` (default): Non-blocking human-prose feedback via `PostInvocation` (Antigravity) and `Stop` `systemMessage` (Claude) whenever robotic phrasing, non-Korean typography symbols, calques, or unrequested technical jargon leak.
- `"proseMode": "strict"` (or `HSTACK_PROSE_MODE=strict`, or explicit per-turn humanize prompt): After all code-verification gates pass, blocks at most once per turn for targeted local refinement when decisive AI tells are detected.
- `"proseMode": "off"`: Disables prose inspection.
