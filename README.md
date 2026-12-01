# hstack (v2.0 Slim Proof Kernel)

[한국어](README.ko.md)

`hstack` v2.0 is a zero-dependency Node.js 18+ ESM dual-host (Antigravity CLI + Claude Code) governance plugin. It condenses the previous 91-file (36,877-line) script codebase into **23 focused modules (3,572 lines, 9.7% of prior size)** while preserving 100% of external contracts (dual-host 6 hooks, 3 MCP tools, 22 Graph CLI commands, HAM planning/cross-audit, setup/doctor) and all 5 security invariants.

## 4-Layer Architecture

| Layer | Modules | Responsibilities & Security Invariants |
| --- | --- | --- |
| Layer 1 Shared Core | `scripts/core/io.mjs`, `scripts/core/guard.mjs`, `scripts/governance/constants.mjs`, `scripts/host/host.mjs` | Atomic `O_NOFOLLOW` I/O, `startTicks`+graveyard locking, fail-closed local FS guard, polynomial ReDoS & reserved-key guard, SHA-256 single-use MCP tokens (`uid`/`0o077`/unlink-first), fail-closed Claude transcript decoder (`origin.kind`, `/compact` boundary), Korean guard, language canary, 5D homeostasis |
| Layer 2 Governance | `scripts/governance/fact-ledger.mjs`, `handoff-store.mjs`, `decide-gate.mjs` | Single canonical transcript ledger (`latestPlannerStepIndex` parity), session-start baseline accounting, 200-file capped `auto-checkpoint.json`, `R1~R9` completion verification gate, risk tiering & destructive-edit detector |
| Layer 3 Hooks & MCP | `prompt-router.mjs`, `pre-tool-use.mjs`, `pre-tool-gate.mjs`, `post-tool-use.mjs`, `post-invocation.mjs`, `stop.mjs`, `hooks/claude.mjs`, `mcp/server.mjs` | Intent-based proactive offload, immediate `/compact` reset, persistent thrashing worker-delegation enforcement (blocking write retries & mutating shell commands while exempting active subagents), save-before-claim auto-checkpoints, host tool-name translation (`Agent`/`Bash`), `verify_completion`/`manage_handoff`/`ham_plan` |
| Layer 4 HAM, Graph & Setup | `scripts/ham/plan.mjs`, `cross-audit.mjs`, `scripts/graph/cli.mjs`, `reducer.mjs`, `host-bridge.mjs`, `scripts/setup.mjs` | `ham_plan` (`plan`/`pin`/`converge`, `HSTACK-RECEIPT v1`), daemonless Graph CLI with 22 commands (exit codes `0/1/49/64/65/69/70`, WAL+CAS, deterministic `factDigest`), `setup`/`doctor` (`D1~D11` + `--live` `L1~L4`)/`uninstall` with dual-host sync |

## Setup, Diagnostics & Tests

```sh
node scripts/setup.mjs setup
node scripts/setup.mjs doctor --live
node test/tiers.mjs fast
node test/tiers.mjs full
node test/tiers.mjs fault
```
