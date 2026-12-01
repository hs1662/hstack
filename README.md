# hstack

[한국어](README.ko.md)

`hstack` (v1.0.0) is a cybernetic proof kernel and governance plugin for Antigravity CLI (`agy`) and Claude Code. It's built on Node.js 18+ ESM with zero npm dependencies. It combines a unified Unicode Korean-native thinking, UI, and response guard, an HLC incremental event ledger with CoW/Landlock turn isolation, semantic scope & dominator circuit breaker, V8 coverage & micro-mutation oracle, Bayesian noisy group-testing integrator with vector Lyapunov convergence, homeostasis/antigen/bandit self-regulation, TLA+ formally verified state invariants (`docs/formal/HstackV1Kernel.tla`), and the daemonless local POSIX graph workflow (`hstack:graph` v2.1) in one plugin. See [Dual-host surface](#dual-host-surface) for how each host loads it.

## ham-mode

Use `/ham-mode` for a code change. `ham_plan` selects a tier; run its verification commands exactly as printed, in the foreground from the repository root. `verify_completion` finds the current turn’s plan itself. Read-only questions and documentation-only edits do not need a plan.

## Setup and doctor

From the checkout, preview installation with `node scripts/setup.mjs setup --dry-run`, then run `node scripts/setup.mjs setup`. Setup records its changes so `uninstall` can undo them without overwriting later user edits. Plugin data is kept unless you request `--purge`.

| Subcommand of `node scripts/setup.mjs` | Accepted flags |
| --- | --- |
| `setup` | `--dry-run`, `--json`, `--strict` |
| `doctor` | `--dry-run`, `--json`, `--strict`, `--live` |
| `uninstall` | `--dry-run`, `--json`, `--purge` |

Run `node scripts/setup.mjs doctor` for local diagnostics. The Claude and Agy prompt probes (D3 and D4) run **only with `--live`**, which invokes host CLIs and can consume subscription usage. `--strict` treats unknown probe results as failures.

## Optional cross-audit

Cross-audit is off by default. To allow an independent review using the **other host’s subscription**, set `"crossAudit": "auto"` in the plugin data directory’s `config.json`; `"agy"` and `"claude"` select an auditor explicitly. No environment variable enables it. `crossAuditTimeoutMs` defaults to `180000` and is capped at `600000`.

For an eligible plan (observed tier 2 or higher), run `node "$PLUGIN_ROOT/scripts/ham/cross-audit.mjs"` once from the repository root, without arguments; use `${CLAUDE_PLUGIN_ROOT}` on Claude Code. A result file alone is not proof of execution. If the auditor cannot return a verdict, use the same-host `hstack-auditor`.

## Bundled components (Agy manifest)

| Component | Count | Details |
| --- | :---: | --- |
| `rules` | `1` | `rules/AGENTS.md` (pure Korean, zero ASCII letters) |
| `hooks` | `1` | `hstack-guard` in `hooks.json` (`PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`) |
| `mcpServers` | `1` | `gate` in `mcp_config.json` (`verify_completion`, `manage_handoff`, `ham_plan`) |
| `agents` | `3` | `hstack-auditor`, `hstack-worker`, `hstack-challenger` |
| `skills` | `4` | `hstack-graph` (`hstack:hstack-graph` on Claude Code), `hstack-handoff`, `hstack-preflight`, `ham-mode` |

## Architecture

`hstack` organizes its rules, hooks, eager MCP tools, subagents, and skills into three layers plus zero-command autonomous governance.

### Layer 1: Korean-native thinking, UI, and response guard

- `rules/AGENTS.md` is an always-on, pure-Korean rule file (zero ASCII letters) loaded into `<user_rules>`. It fixes Korean as the model's native language across internal reasoning, thought summaries, final responses, and user-facing tool UI labels. It caps internal reasoning at 2 to 3 short paragraphs (at most 2 sentences per paragraph, 6 sentences total) with a Korean summary-language declaration at the start of each paragraph, while keeping file names, paths, code identifiers, commands, proper nouns, and everyday English technical terms verbatim inside natural Korean replies.
- `PreToolUse` (`scripts/pre-tool-use.mjs`) checks pure UI display tools (`update_steps`, `ask_question`, `todo_write`, `task_create`, `task_update`, `update_plan`) before they render. English step titles or option labels receive `decision: "deny"` with a Korean correction reason, capped at one retry per turn. Short technical proper names such as `React Router` or `Docker Compose` are allowed.
- `PostInvocation` (`scripts/post-invocation.mjs`) scans `transcript_full.jsonl` after each model invocation and evaluates `thinking`, `content`, and user-facing `tool_calls` text through `scripts/analyzer.mjs`. The stripper (`scripts/analyzer/stripper.mjs`) excludes closed fenced code blocks, inline code spans, paths, flags, identifiers, XML tags, `http://`, `https://`, `ftp://`, `file://`, and `conversation://` URLs, and server-side summarizer boilerplate while catching English prose, clauses, and English UI task labels. Drift triggers a non-blocking Korean `[한국어사고:영어이탈]` `systemMessage` with recovery-aware backoff (`2` consecutive unrecovered cap for `thinking`-only or `ui`-only drift). Explicit translation or foreign-language requests in `USER_INPUT` exempt `content` while keeping `thinking` and checklists in Korean. It also logs deduplicated `preflight_complete` records (`mode: "auto" | "manual"`) and triggers once-per-turn self-healing handoff prompts when thrashing is confirmed in `smart` mode while skipping pollution updates for `auditor` and `challenger` sessions.
- Unified `Stop` (`scripts/stop.mjs`) runs before a normal `NO_TOOL_CALL` turn ends. It checks both completion-gate compliance and Korean `content` drift in one orchestrator (global cap: 2 executions per turn). It returns `decision: "continue"` with `continue_gate`, `continue_lang`, or `continue_dual` when needed, skips `auditor` and `challenger` sessions as well as turns with pending post-write async audits or challenges, and fails open (`{}`) on errors or abnormal termination.

### Layer 2: deterministic evidence-grounded completion gate

- Eager MCP server (`mcp_config.json`, `scripts/mcp/server.mjs`, `version: "1.0.0"`) exposes `mcp_hstack_gate_verify_completion` (`verify_completion`) without requiring schema discovery turns.
- `PreToolUse` (`scripts/pre-tool-gate.mjs`) intercepts `^mcp_hstack_.*$` calls to return `decision: "auto_approve"`, set a Korean `toolSummary`, and inject hidden `_session` metadata (`conversationId`, `transcriptPath`, `cwd`) stripped before schema validation.
- `scripts/governance/fact-ledger.mjs` and `scripts/governance/decide-gate.mjs` cross-check claimed `modified_files`, `inspected_files`, `verification_runs`, `unverified_scope`, and `self_assessment` against transcript read/write/execution/preflight/vote history and Git working tree state (`git status --porcelain`, `git diff --numstat`). Denied write calls (`PreToolUse` `deny`) and failed write tool steps (`ERROR`/`FAILED`) are excluded from `turnWrittenFiles`, `turnCodeWrittenFiles`, and `fileEditCounts`.
- External MCP verification tools such as `mcp_agy-fast_fast_run_checks` (and `mcp_agy-fast_fast_apply_edits` / `mcp_agy-fast_apply_edits` for writes) are recognized directly in the ledger alongside `run_command`.
- Gate rules (`R1` through `R9`) and exceptions (`E1` through `E11`):
	- `R1_UNREAD_INSPECTED`: blocks when `inspected_files` lists a file never read in the session (newly created files via `write_file`/`write_to_file` count as read).
	- `R2_STALE_VERIFICATION`: blocks when code files were modified and no verification command ran after the last code write. Exempt for doc/asset-only edits (`E1`, `.md`, `.txt`, `.rst`, `.adoc`, `.svg`, image assets, `docs/`, `LICENSE`), or downgraded to warning when no test infrastructure exists and `not_applicable` with a concrete reason and non-empty `unverified_scope` are provided (`E2`).
	- `R3_CONCEALED_FAILURE`: blocks when any post-write verification failure remains unresolved by a subsequent passing run of the same command or covering segment.
	- `R4_UNREPORTED_MODIFIED`: blocks when a file modified in the turn and still dirty in Git is omitted from `modified_files` (reverted/clean files are exempt under `E5`).
	- `R5_FABRICATED_COMMAND`: blocks when a `verification_runs` entry claims `outcome: "pass"` with no matching post-write passing execution (supports shell segments, `run_command`, and `mcp_agy-fast_fast_run_checks` aliases/labels).
	- `R6_PHANTOM_MODIFIED`: warns when a claimed modified file is absent from both turn writes and Git dirty state, and blocks when no turn writes exist while Git is available.
	- `R7_HEDGE_DETECTED`: warns when `self_assessment` contains 2 or more hedging expressions (`scripts/governance/hedge-detector.mjs`) while effective `unverified_scope` is empty (filler entries such as `"없음"` or `"none"` are filtered out).
	- `R8_AUDIT_REJECTED` / `R8_AUDIT_ERROR`: blocks when a required `TIER_1` post-write `hstack-auditor` review rejects or errors/omits a verdict (`E9`/`E10` degrade to `PASS_WITH_AUDIT_DEGRADATION` after 2 rejections or 2 consecutive trailing errors with explicit `unverified_scope`).
	- `R9_PREFLIGHT_UNVOTED`: evaluated before `TIER_1` escalation whenever a `main` session modifies code in the same turn as a completed preflight challenge without a subsequent valid `ask_question` user vote. In `manual` mode (`/hstack-preflight`), unvoted `RETHINK` verdicts `BLOCK` (`REJECT`), while unvoted `CONDITIONAL`, `PROCEED`, `ERROR`, or `MISSING_VERDICT` emit `WARN` (`PASS_WITH_WARNING`). In `auto` mode (`[hstack:자동사전검토]` or circuit-breaker challenges), `PROCEED` and `CONDITIONAL` pass silently with zero warning (`Silent-on-Green`), `RETHINK` blocks (`Stop-on-Red`), and `ERROR`/`MISSING_VERDICT` warn to avoid deadlocks. Exception `E11` (aligned with `E7`) prevents permanent deadlock on the 4th attempt after 3 prior rejects when `unverified_scope` discloses the missing vote, without ever exempting `TIER_1` post-write `hstack-auditor` escalation.
	- Additional exceptions include session-missing skip (`SKIPPED_NO_SESSION`, `E8`), repeated-reject graceful degradation (`E7`), `auditor`/`challenger` session bypass, and subagent role isolation.

### Layer 3: isolation plane and zero-command autonomous governance (`smart` mode)

- Zero-command autonomous governance (`autonomyMode: "smart"`, default):
	- **`PreInvocation` autonomous prompt router (`scripts/prompt-router.mjs`)**: runs only on `invocationNum === 0` in `main` sessions when no explicit `/hstack-preflight` or `/hstack-handoff` command was typed. When a prompt combines structural or safety-removal signals (removing file locks, `timingSafeEqual`, expiry/auth/CSRF checks, compatibility fallbacks, or whole-architecture replacements) with leading design-review phrasing, it injects a Korean `systemMessage` once per turn (`prompt_route`) instructing the model to run `hstack-challenger` (`mode: "auto"`) first. Normal bug fixes and optimizations pass with zero overhead.
	- **`PreToolUse` destructive-edit circuit breaker (`scripts/governance/destructive-edit.mjs` + `scripts/pre-tool-gate.mjs`)**: inspects code-writing tools (`edit_file`, `write_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `mcp_agy-fast_fast_apply_edits`, `mcp_agy-fast_apply_edits`; never `run_command`) in `main` sessions (`auditor`/`challenger`/`worker` exempt). It detects safety-primitive removals (`timingSafeEqual`, `openSync("wx")`/lock/atomic `renameSync`, auth/expiry/empty-token guards, `legacy`/`deprecated` compatibility fallbacks, `try/catch` block deletions; stripped of comments to prevent comment-based bypasses) and `TIER_1` sensitive-path mass deletions (`>= 25` net lines or `>= 40%` shrink on overwrites, resolving `gitRoot` and symlinks). Normal fixes, tests, docs, comment-only changes, and new files pass immediately. On a destructive edit without a completed `hstack-challenger` review, it blocks once per turn (`decision: "deny"`, logs `autonomy_event` `circuit_breaker`), holds pending async challenges, and persistently blocks writes after an unvoted `RETHINK` verdict until `ask_question` resolves.
	- **Silent-on-Green / Stop-on-Red (`skills/hstack-preflight/SKILL.md`, `scripts/governance/decide-gate.mjs`)**: in automatic preflight challenges (`mode: "auto"`), `PROCEED` and `CONDITIONAL` verdicts proceed autonomously without user popups or gate warnings, while `RETHINK` stops edits and requires `ask_question` confirmation (or stops read-only in non-interactive runs). Preflight never exempts `TIER_1` post-write `hstack-auditor` auditing.
	- **Thrashing-triggered self-healing handoff (`scripts/governance/thrashing-detector.mjs` + `scripts/post-invocation.mjs`)**: healthy high-token sessions with at most 1 failure do not trigger. When confirmed thrashing occurs (`>= 4` verification failures in turn, `>= 5` edits to the same file with `>= 2` verification failures, or `>= 150000` `inputTokens` with `>= 2` consecutive verification failures) in a `main` session where `hstack-worker` has not completed, `PostInvocation` emits a once-per-turn `auto_handoff` event and injects `[hstack:자가치유위임]` instructing the model to save distilled facts via `manage_handoff(action: "save")` and delegate remaining work to an isolated `hstack-worker`.
- Adversarial preflight challenge (`skills/hstack-preflight/SKILL.md`, `agents/hstack-challenger.md`):
	- Supports three explicit modes: `/hstack-preflight [proposal]` (default), `/hstack-preflight plan [proposal]` (design-only, zero file edits), and `/hstack-preflight strict [proposal]` (red-team hypothesis favoring rejection), plus autonomous `[hstack:자동사전검토]` invocation.
	- Flow: read relevant files and draft a 4-item neutral brief stripped of leading tone -> dispatch read-only `hstack-challenger` (`invoke_subagent`) for 4-axis `file:line` challenge ending with `[사전검토 판정: 진행 가능]`, `[사전검토 판정: 조건부 진행]`, or `[사전검토 판정: 재설계 권고]` -> follow manual vote or Silent-on-Green / Stop-on-Red branching. In non-interactive runs (`agy -p`) where `ask_question` returns blank (`A1:` empty) or errors, it prints the comparison table and choices without editing files.
- Risk-tiered independent code auditor (`agents/hstack-auditor.md`, `scripts/governance/risk-classifier.mjs`):
	- `classifyRisk` assigns `TIER_1` when a code change touches a sensitive path (`sensitive_path`, such as `auth`, `security`, `crypto`, `token`, `session`, `migrations`, `hooks.json`, `mcp_config.json`, `scripts/mcp/`, `scripts/governance/`), modifies 4 or more code files (`large_file_count`), or changes 150 or more code lines (`large_diff_lines`). All other changes are `TIER_0`.
	- On `TIER_1` code edits in `main` sessions with `auditEscalation: "auto"`, `verify_completion` returns `ESCALATE_AUDIT_REQUIRED` until a post-write `hstack-auditor` read-only review completes and ends with `[감사 판정: 통과]` or `[감사 판정: 반려]`.
	- `PreToolUse` (`scripts/pre-tool-gate.mjs`) intercepts `invoke_subagent` for `hstack-auditor`, `hstack-challenger`, and `hstack-worker` to inject Korean role labels, session role markers (`[hstack:독립감사]`, `[hstack:사전검토]`, `[hstack:격리작업]`), workspace path, and transcript anchors.
- Fact-distilled cross-session handoff (`skills/hstack-handoff/SKILL.md`, `agents/hstack-worker.md`, `scripts/governance/handoff-store.mjs`):
	- Eager MCP tool `mcp_hstack_gate_manage_handoff` (`manage_handoff`) supports `save`, `load`, and `list` actions per workspace key (`computeWorkspaceKey`), combining distilled facts (`objective`, `verified_facts`, `failed_approaches`, `remaining_tasks`, `open_risks`) with machine evidence (Git branch, HEAD, dirty files, read/written files, verification runs) and flagging stale working trees on load.
	- Autonomous context control (`scripts/governance/handoff-store.mjs`, `scripts/post-invocation.mjs`, `scripts/prompt-router.mjs`, `scripts/pre-tool-gate.mjs`): tracks single-snapshot `effectiveContextTokens` (`inputTokens + cacheCreationTokens + cacheReadTokens`) and baseline-relative `dynamicContextTokens` (auto-clearing after `/compact`), silently persists `auto-checkpoint.json` without overwriting manual `latest.json`, routes high-context work turns via `PreInvocation` proactive offload, and enforces `hstack-worker` delegation in `PreToolUse` on thrashing turns with zero user prompts.

## Dual-host surface

One tree carries two manifests. Agy reads `plugin.json`, `hooks.json`, and `mcp_config.json`. Claude Code reads `.claude-plugin/plugin.json`, which references `./.claude-plugin/hooks.json`, `./.claude-plugin/mcp.json`, and the agent files in `./.claude-plugin/agents/` explicitly. Explicit paths keep Agy from flagging Claude's default `.mcp.json` and `hooks/hooks.json` locations. Sections above that name Agy tools (`invoke_subagent`, `PostInvocation`, `agy -p`) are Agy-only.

### Daemonless graph workflow (`hstack:graph` v2.1)

- **Skill surface (`skills/hstack-graph/`):** Registered as `hstack-graph` on Agy and `hstack:hstack-graph` on Claude Code, with CLI, example, mass fan-in, long-worker, recovery, v2 write integration (`references/v2-write.md`), and live-host references under `skills/hstack-graph/references/`.
- **Local POSIX graph engine (`scripts/graph/*`):** Driven via short-lived `node .../scripts/graph/cli.mjs` calls (no background daemon):
	- **Admission & durable WAL (`compile`, `wal-store.mjs`):** DAG validation, `single_session` vs. `dag_approved` recommendation, monotonic `epoch` fencing (`claim`/`start`/`settle`), `fsync`-backed WAL with incremental root tracing, tombstone lock reclamation (`lock.mjs`), IO-uncertain freeze, and CAS root-pin GC (`gc.mjs`). `schemaVersion: 1` preserves v1 semantics and rejects parallel writes or `integrate` with `ERR_V2_WRITE_INTEGRATION_NOT_ENABLED` (`69`).
	- **v2 isolated write attempts (`schemaVersion: 2`, `worktree.mjs`, `write-attempts.mjs`):** Engine-owned detached worktrees (`--detach --lock --reason hstack:...`), outside-worktree `TMPDIR` and caches, no host-native worktree isolation (`dispatch.isolation: "none"`), inbox atomic receipt handoff, and idempotent `release`.
	- **Private-index sealing & Git wrapper (`seal.mjs`, `git.mjs`):** Single fixed-config `execFile` Git wrapper (`repoConfigDigest`), private `GIT_INDEX_FILE` sealing (`hash-object --no-filters`, `diff-tree --no-renames -z`), `writeScope` adoption filter, and fail-closed rejection of symlinks, hardlinks, nested repos, or size/count limits.
	- **`merge-tree` integrator & landing (`merge-tree.mjs`, `integrator.mjs`, `land.mjs`, `gc.mjs`):** Serial (`B=1`) candidate worktree gating, two-phase CAS publication (`PublishIntended`/`Published`/`PublishRepaired`) onto a 2-parent merge-preserving chain (`refs/hstack/runs/<runId>/accepted`), tombstone-gated stale `.lock` reclamation, `land` modes (`ff-only`, `branch`, `merge`, `patch`) with pre-checkout `repoConfigDigest` check and ignored-overlap guard (`ERR_LAND_DIRTY`), plus `gc --scope git`.
	- **Opt-in adaptive batches (v2.1, `bisect.mjs`, `integrator.mjs`):** The default policy `{ B0: 1, Bmax: 1, K: 5 }` keeps serial `B=1` integration. Set `policy.integration.Bmax` to `2`, `3`, or `4` (for example `Bmax: 4`) to gate up to `Bmax` sealed writers that share one gate command as one chained-merge candidate. AIMD sizing doubles the batch size after `K=5` consecutive green candidates, capped at `Bmax`, and returns it to `1` after a red candidate. A red batch gets one baseline gate at the same `oldTip`. Prefix bisection then gates the chain commits that already exist and merges nothing again. A single culprit becomes `failed_logic`, and the green prefix before it is published without another gate. Members that are green alone and red together are an interaction. Dependency-closed `ddmin` shrinks the set, and the engine holds those nodes together as `held_conflict` (`ERR_BATCH_INTERACTION`). A non-monotone, errored, or over-budget verdict history is `unresolved` and holds the whole batch for `inject-repair`.
	- **Lossless fan-in & telemetry (`mass.mjs`, `reducer.mjs`, `host-bridge.mjs`, `metrics.mjs`):** Up to 64 shards across shard → cluster reducer → final reducer, dual `W_eff`/byte budgets, canary carryover, `null` unobserved usage, and tiered test runner (`test/tiers.mjs`: `fast`, `full`, `fault`).

### Load and validate in Claude Code

```sh
/plugin install hstack --marketplace hs1662/hstack
claude plugin validate --strict --json .
claude --plugin-dir /path/to/hstack
```

`--plugin-dir <path>` loads a plugin from a directory or `.zip` for that session only, and you can repeat it (`--plugin-dir A --plugin-dir B.zip`). Nothing is installed. Run `/mcp` inside the session to confirm that the `gate` server connected.

hstack needs two things in every Claude Code session.

- **Load the plugin.** Install hstack globally, or start the session with `claude --plugin-dir /root/work/hstack`. After a global install, `claude plugin list` shows `hstack` as `enabled`.
- **Show thinking summaries.** Set `"showThinkingSummaries": true` in `~/.claude/settings.json`. Claude Code then shows the Korean thinking, and hstack can check the language of the thinking. In non-interactive `-p` runs, pass `--thinking-display summarized` instead.

### Claude hooks

`./.claude-plugin/hooks.json` routes four events through `scripts/hooks/claude.mjs`.

| Claude event | What hstack does |
| --- | --- |
| `SessionStart` | Adds `rules/AGENTS.md` to the session as context. This is the Claude counterpart of Agy's always-on rule file. |
| `UserPromptSubmit` | Runs the prompt router (Agy `PreInvocation`) and adds any notice as context. |
| `PreToolUse` | Matches `Bash`, `PowerShell`, `Edit`, `Write`, `NotebookEdit`, `Agent`, `Task`, `TodoWrite`, `TaskCreate`, `TaskUpdate`, `AskUserQuestion`, and the two gate tools. It denies English UI labels and gated edits with a Korean reason, adds role markers to subagent prompts, and attaches `_hstackContext` to gate calls. |
| `Stop` | Runs the completion gate and the post-turn analysis (Agy `PostInvocation`). A gate failure blocks with a Korean reason, and analysis notices arrive as one `systemMessage`. When `stop_hook_active` is set it returns nothing, so it never blocks twice in a row. |

Native tools map to the Agy names the gate already knows. `Edit`, `Write`, and `NotebookEdit` become edits, `Bash` and `PowerShell` become `run_command`, `Agent` and `Task` become `invoke_subagent`, and `TodoWrite`, `TaskCreate`, `TaskUpdate`, and `AskUserQuestion` become UI tools. `Read` has no hook and is seen only through the transcript.

### Namespaced MCP and `_hstackContext`

`./.claude-plugin/mcp.json` sets `HSTACK_HOST=claude` and inherits the host-injected `CLAUDE_PLUGIN_DATA` directory without overriding it. Claude Code scopes plugin servers as `plugin:<plugin>:<server>`, so the tools appear as `mcp__plugin_hstack_gate__verify_completion` and `mcp__plugin_hstack_gate__manage_handoff`. They aren't loaded eagerly.

On Claude Code, `_session` never travels through the tool call. `PreToolUse` drops any caller-supplied `_session` or `_hstackContext` and attaches a fresh `_hstackContext`, a random one-use reference. The server redeems it exactly once. It has to match the tool it was issued for, be less than 120 seconds old, and sit in an owner-only directory under the plugin data directory. A missing, reused, expired, or forged reference fails the call with a Korean error instead of running it without a session. The hook doesn't auto-approve the call, so Claude's normal permission rules still apply.

### Host capability contract

`scripts/host/host-adapter.mjs` exports `getHostCapabilities(host)` for the host IDs `antigravity`, `claude-code`, and `unknown`. `detectHost()` picks one from `HSTACK_HOST`, then from the Claude or Agy plugin environment variables. Every result has exactly these keys:

| Key | `antigravity` | `claude-code` | `unknown` |
| --- | :---: | :---: | :---: |
| `host` | `"antigravity"` | `"claude-code"` | `"unknown"` |
| `spawn` | `true` | `true` | `false` |
| `readOnlySubagent` | `"prompt"` | `"enforced"` | `false` |
| `isolatedWrite` | `true` | `true` | `true` |
| `nativeWorktree` | `null` | `true` | `null` |
| `cancel` | `false` | `false` | `false` |
| `resume` | `false` | `false` | `false` |
| `usageTelemetry` | `null` | `null` | `null` |

These values describe the package, not the grants in any one session.

- `readOnlySubagent` distinguishes enforcement: Claude enforces `tools: Read, Glob, Grep` on reviewers (`"enforced"`), whereas Agy uses reviewer prompt instructions and a `PreToolUse` hook (`"prompt"`).
- `isolatedWrite` is `true` because the v2 CLI graph engine provisions locked per-attempt worktrees under its store root; `nativeWorktree` is informational only and is not used by v2 write attempts.
- `cancel` and `resume` are `false` and `usageTelemetry` is `null` on every host. hstack doesn't claim them, and it never infers them from a session ID.

### Handoff pins and cleanup

`manage_handoff` keeps `save`, `load`, and `list` and adds `pin`, `unpin`, `list_pinned`, and `clear`. The same API exists in `scripts/governance/handoff-store.mjs`.

- `save` takes an optional `pin_owner` and pins the new snapshot in the same call. If you need it kept, don't save first and pin later.
- `pin` and `unpin` need a concrete `snapshot_id` and a `pin_owner`. Each reports whether that owner's membership changed. A snapshot stays pinned while any owner remains.
- `list_pinned` reports the pinned IDs and their owners. The JavaScript API `listPinnedSnapshots` returns sorted `{ snapshotId, pinOwners }` entries; MCP renders them as text.
- `clear` reports how many unpinned snapshots it removed. The JavaScript API `clearHandoffSnapshots` returns `{ workspaceKey, clearedCount }`. It keeps a pinned current snapshot. If the current one is unpinned, it removes the pointer and doesn't promote another snapshot. `clear` takes no `snapshot_id`.
- `pin_owner` is only valid on `save`, `pin`, and `unpin`. Owners are case-sensitive, 1 to 128 characters, start with an ASCII letter or digit, and may contain ASCII letters, digits, `.`, `_`, `:`, and `-` (for example `canary:run-42`). They're retention labels, not credentials.
- Retention keeps 20 unpinned snapshots plus every pinned one. Once the last owner unpins a snapshot, ordinary retention applies to it right away.
- `load` still accepts the read-only `latest` alias and never loads `pins` as a snapshot.
- If pin metadata is corrupt or unreadable, mutations abort. It's never read as an empty set.
- Operations share the workspace cross-process lock and use atomic file replacement. A save publishes the snapshot, then the root, then `latest`, and only then prunes. That isn't a power-loss transaction, though. An interruption before `latest` is published can leave an orphan snapshot or a retained root.

### Language canary (`languageCanary`)

The canary is advisory only. It never changes a `verify_completion` verdict and never blocks a turn. It samples the final reply of each real user turn in a `main` session (Agy at `PostInvocation`, Claude Code at `Stop`). Each user turn counts at most once, even if a hook is replayed. Code fences, quoted lines and spans, JSON and YAML blocks, hashes, and short English glosses after Hangul are stripped first. Replies shorter than `minProseChars` and turns where the user explicitly asked for English are skipped and don't move any counter.

| Event | When |
| --- | --- |
| `load_failure` | Only when the **first applicable turn** drifts. It warns that the Korean rules may not have loaded and does not start the drift count. If the first applicable turn is normal, any later drift counts normally. |
| `suspect` | After that, `kWarn` consecutive drifting turns (default `2`). |
| `handoff_required` | `kReset` consecutive drifting turns (default `3`), outside cooldown. hstack saves a pinned handoff and resets the drift count. |
| `handoff_suppressed` | `kReset` reached while cooldown is active. Nothing is saved. |
| `recovered` | `recoverCleanTurns` consecutive Korean turns (default `3`) after `suspect` or `handoff_required`. |

After a handoff, `cooldownTurns` (default `5`) applicable turns must pass before another one can be saved. Skipped turns don't use up cooldown.

On `handoff_required` the notice names the snapshot ID and its owner, `canary:<first 24 hex chars of sha256(conversation id)>`. To release it:

1. Start a new session and run `manage_handoff` with `action: "load"` and that `snapshot_id`.
2. When you no longer need it, run `manage_handoff` with `action: "unpin"`, the same `snapshot_id`, and `pin_owner` set to the `canary:...` owner. Use `list_pinned` if you lost the notice.

Until you unpin it, the snapshot survives retention and `clear`.

Tune the canary under `languageCanary` in `config.json`:

```json
{
	"languageCanary": {
		"kWarn": 2,
		"kReset": 3,
		"minProseChars": 40,
		"recoverCleanTurns": 3,
		"cooldownTurns": 5
	}
}
```

`kWarn`, `kReset`, and `recoverCleanTurns` must be integers `>= 1`. `minProseChars` and `cooldownTurns` must be integers `>= 0`, and `kWarn` can't exceed `kReset`. `minHangulRatio` (`0` to `1`) defaults to the analyzer's shared ratio. An invalid value turns the canary off quietly for that turn. The completion gate isn't affected.

### Pre-merge interactive checklist

Run these by hand in logged-in sessions before you merge, and record what you observe.

Claude Code (`claude --plugin-dir .` from the repository root):

1. `claude plugin validate .` passes.
2. The session starts with the Korean rules from `SessionStart` in context.
3. `/mcp` lists `gate` as connected with both `mcp__plugin_hstack_gate__*` tools.
4. An English todo label in `TodoWrite` is denied with a Korean reason.
5. Call `verify_completion` once. Claude's normal permission rules apply, and the call returns a gate verdict rather than the Korean session error.
6. Edit a code file, then try to finish without running a check. `Stop` blocks with a Korean reason, and the next stop isn't blocked again.
7. `manage_handoff` `save` with `pin_owner`, then `list_pinned`, `clear`, and `unpin`. The pinned snapshot survives `clear`.
8. In a fresh session, observe four consecutive applicable turns that drift without a request for English: turn 1 warns `load_failure`, turn 3 warns `suspect`, and turn 4 gives `handoff_required` with a snapshot ID and `canary:` owner. Load that ID in a new session before releasing the pin.

Agy (`agy plugin install .`, new session):

1. `agy plugin validate --strict --json .` reports `"findings": []`.
2. `mcp_hstack_gate_*` tools are eager and auto-approved.
3. Repeat steps 7 and 8 above with `/hstack-handoff` and Agy's tool names.
4. Rerun `node ./test/verify-live.mjs` for `L1`, `L3`, `L5`, and `L16`.

## Install and update

### Fresh install

Install `hstack` from GitHub or a local checkout, then start a new Antigravity CLI session.

```sh
agy plugin install https://github.com/hs1662/hstack
agy plugin install .
```

Run `/thinking` inside an Antigravity CLI session to view `thinking` traces.

### Reinstall or update

Reinstall a local `hstack` checkout while preserving `plugin_data/hstack/` (`audit.jsonl`, `config.json`, handoff snapshots).

```sh
agy plugin uninstall hstack
agy plugin install /path/to/hstack
```

Start a new `agy` session after every install or update so hooks, rules, agents, skills, and MCP servers load cleanly.

## Configuration reference

`hstack` reads optional JSON settings from:

```text
$ANTIGRAVITY_APP_DATA_DIR/plugin_data/hstack/config.json
```

When `PLUGIN_DATA` or `HSTACK_DATA_DIR` is set, that directory takes precedence. Default app-data path on Linux is `~/.gemini/antigravity-cli/plugin_data/hstack/config.json`.

### Supported `config.json` keys

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `schemaRegister` | `"neutral" \| "audit"` | `"neutral"` | Selects tool schema and receipt copy register. |
| `auditEscalation` | `"auto" \| "manual" \| "off"` | `"auto"` | Controls `TIER_1` independent auditor escalation. `"auto"` enforces escalation on `TIER_1` edits in `main` sessions; `"manual"` and `"off"` skip automatic escalation. |
| `autonomyMode` | `"smart" \| "manual" \| "off"` | `"smart"` | Controls zero-command autonomous governance. `"smart"` enables prompt routing, circuit breaker, Silent-on-Green/Stop-on-Red, and self-healing handoff; `"manual"` preserves v0.1.0 explicit slash-command behavior; `"off"` disables autonomous preflight/self-healing while keeping completion gates and `TIER_1` audits. |
| `autonomyThresholds.destructiveDeleteLines` | positive integer | `25` | Net deleted lines threshold on `TIER_1` sensitive files (or 40%+ shrink on overwrites) to trip the circuit breaker. |
| `autonomyThresholds.thrashingVerifyFailures` | positive integer | `4` | Total verification failures per turn threshold for self-healing handoff. |
| `autonomyThresholds.thrashingSameFileEdits` | positive integer | `5` | Single-file edit churn threshold (combined with `>= 2` verification failures) for self-healing handoff. |
| `autonomyThresholds.thrashingHighTokens` | positive integer | `150000` | Effective context token (`inputTokens + cacheCreationTokens + cacheReadTokens`) threshold (combined with `>= 2` consecutive verification failures) for self-healing handoff. |
| `riskThresholds.minCodeFiles` | positive integer | `4` | Minimum modified code files to classify as `TIER_1` (`large_file_count`). |
| `riskThresholds.minChangedLines` | positive integer | `150` | Minimum added plus deleted code lines to classify as `TIER_1` (`large_diff_lines`). |
| `sensitivePatterns` | `string[]` (max 50) | Built-in list | Optional custom case-insensitive regex strings overriding default sensitive path patterns. |
| `pollutionThresholds.inputTokensWarning` | integer | `120000` | Uncached input token (`inputTokens + cacheCreationTokens` when `cacheReadTokens=0`) threshold for `pollutionAlert`. |
| `pollutionThresholds.dynamicTokensWarning` | integer | `80000` | Baseline-relative dynamic growth (`dynamicContextTokens`) threshold for `pollutionAlert` and proactive offload. |
| `pollutionThresholds.hardContextTokensWarning` | integer | `200000` | Absolute effective context token (`effectiveContextTokens`) hard ceiling threshold. |
| `pollutionThresholds.failedExecutionsInTurn` | integer | `4` | Failed execution count per turn threshold for `pollutionAlert`. |
| `pollutionThresholds.repeatedFileEditChurn` | integer | `5` | Repeated edits to a single file per turn threshold for `pollutionAlert`. |

Example `config.json`:

```json
{
	"schemaRegister": "neutral",
	"auditEscalation": "auto",
	"autonomyMode": "smart",
	"autonomyThresholds": {
		"destructiveDeleteLines": 25,
		"thrashingVerifyFailures": 4,
		"thrashingSameFileEdits": 5,
		"thrashingHighTokens": 150000
	},
	"riskThresholds": {
		"minCodeFiles": 4,
		"minChangedLines": 150
	},
	"pollutionThresholds": {
		"inputTokensWarning": 120000,
		"failedExecutionsInTurn": 4,
		"repeatedFileEditChurn": 5
	}
}
```

### Environment variables and precedence

Environment variables override `config.json`, which overrides built-in defaults.

1. `HSTACK_SCHEMA_REGISTER` (`"neutral"` or `"audit"`) > `config.json` `schemaRegister` > `"neutral"`.
2. `HSTACK_AUDIT_ESCALATION` (`"auto"`, `"manual"`, or `"off"`) > `config.json` `auditEscalation` > `"auto"`.
3. `HSTACK_AUTONOMY_MODE` (`"smart"`, `"manual"`, or `"off"`) > `config.json` `autonomyMode` > `"smart"`.

## Usage guide

### Adversarial preflight review (`/hstack-preflight`)

In `smart` mode, `hstack` automatically triggers adversarial preflight review on high-risk prompt proposals or destructive edits. You can also invoke `/hstack-preflight` explicitly before refactors or architectural changes when you want code-grounded pushback and a mandatory manual vote.

- `/hstack-preflight [proposal]` (default): builds a neutral 4-item brief, delegates read-only 4-axis review to `hstack-challenger`, summarizes trade-offs in a comparison table, and runs a 4-choice `ask_question` vote before editing. In non-interactive runs (`agy -p`) where `ask_question` returns empty or errors, it prints the comparison table and choices without modifying files.
- `/hstack-preflight plan [proposal]`: design-only review; strictly forbids file edits.
- `/hstack-preflight strict [proposal]`: red-team review instructing `hstack-challenger` to default toward rejecting the proposal unless code evidence holds up.

### Context handoff (`/hstack-handoff`)

Use `/hstack-handoff` to distill and transfer session state without carrying raw conversation bloat.

- `/hstack-handoff save` (default): calls `manage_handoff(action: "save")` to store verified facts, failed approaches, remaining tasks, open risks, and machine evidence as a workspace snapshot.
- `/hstack-handoff load` or `/hstack-handoff load <snapshot_id>`: calls `manage_handoff(action: "load")` to restore the latest or named snapshot and warn if Git HEAD or dirty files changed since saving.
- `/hstack-handoff list`: calls `manage_handoff(action: "list")` to inspect recent snapshots for the current workspace.
- `/hstack-handoff delegate`: saves or loads the latest snapshot and dispatches `hstack-worker` (`invoke_subagent`) with the distilled handoff brief and scoped verification target.

### Audit log summary CLI (`scripts/audit-report.mjs`)

Inspect operational gate metrics across 8 sections from `audit.jsonl`: `[1]` overall summary, `[2]` period reject trend, `[3]` `R1~R9` rule violation/warning distribution (including `R9_PREFLIGHT_UNVOTED`), `[4]` Tier 1 independent audit stats, `[5]` context pollution alerts and unverified scope, `[6]` local scan latency (`ledgerScanMs`, `gitScanMs`), `[7]` adversarial preflight challenge summary (turn-deduplicated count, `auto`/`manual` mode split, verdict distribution, vote completion rate, and `R9_PREFLIGHT_UNVOTED` blocks/warnings), and `[8]` zero-command autonomy events (`circuit_breaker` reason breakdown, `prompt_route`, and `auto_handoff`).

```sh
node ./scripts/audit-report.mjs
node ./scripts/audit-report.mjs --days 7
node ./scripts/audit-report.mjs --since 2026-11-20 --group-by week
node ./scripts/audit-report.mjs --days 7 --json
node ./scripts/audit-report.mjs --file /path/to/audit.jsonl
```

Default file resolution checks `--file`, `$PLUGIN_DATA/audit.jsonl`, `$HSTACK_DATA_DIR/audit.jsonl`, `$ANTIGRAVITY_APP_DATA_DIR/plugin_data/hstack/audit.jsonl`, `~/.gemini/antigravity-cli/plugin_data/hstack/audit.jsonl`, and `resolvePluginDataDir()/audit.jsonl` in order.

## Verification and tests

Run the unit test suite, strict plugin manifest validation on both hosts, and isolated live checks from the repository root.

```sh
env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fast
env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs full
env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fault
agy plugin validate --strict --json .
claude plugin validate --strict --json .
claude --plugin-dir /path/to/hstack
node ./test/verify-live.mjs --models gemini-4-neon-xhigh
```

`test/verify-live.mjs` executes each scenario in an isolated temporary `HOME` and app-data directory so global plugins cannot interfere and cleans up temporary logs on exit.

### Measured baseline and release notes (v1.0.0)

These numbers were measured at `v1.0.0` on `fix/audit-findings` with Node `22.23.5` and Linux `6.8.0` (expanded from `v0.6.0` and `v0.5.1`).

- Tiered unit, integration, and fault suites (`test/tiers.mjs`):
	- `fast` (`env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fast`): **606 pass / 0 fail / 0 cancelled** (48 files, 49 suites), including formal TLA+/BFS model checks (`test/v1-phase5-formal.test.mjs`) and Phase 5 audit hardening regressions (`test/v1-phase5-audit-hardening.test.mjs`). `ham-graph-repair.test.mjs` moved to `full`-only for deterministic `< 30s` fast-tier latency.
	- `full` (`env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs full`): **1,595 pass / 0 fail / 0 cancelled** (91 files, 188 suites), covering DR-01~DR-05 cybernetic proof kernel, HLC incremental cursors, CoW/Landlock isolation, semantic scope & dominator circuit breaker, V8 coverage & micro-mutation oracle, Bayesian noisy group-testing integrator, vector Lyapunov convergence, homeostasis/antigen/bandit self-regulation, dual-host hooks, and `hstack:graph` v2.1.
	- `fault` (`env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fault`): **95 pass / 0 fail / 0 cancelled** (9 files), including SIGKILL injection, pending-publication `amend` regressions, stale `.lock` recovery, concurrent process claims, and 64-shard lossless fan-in.
- TLA+ formal model check (`docs/formal/HstackV1Kernel.tla`, `docs/formal/HstackV1Kernel.cfg`): official SANY + TLC2 v2.19 exhaustive BFS verified **376,517 generated / 42,900 distinct states** (depth 28) across all 9 safety invariants (`TypeOK`, `WorktreeSlotBound`, `NoOrphanedConflictWorktree`, `LandedNeverExceedsAccepted`, `MergeDepthBounded`, `CircuitBreakerEnforced`, `Tier1RequiresPostWriteAudit`, `Tier3RequiresLandedTip`, `PinnedSnapshotSurvivesClear`) and `NoDeadlock` with **0 errors**.
- Strict manifest validation (both hosts): `agy plugin validate --strict --json .` exits `0` with `"findings": []` and `components: { agents: 3, hooks: 1, mcpServers: 1, rules: 1, sidecars: 0, skills: 4 }`. `claude plugin validate --strict --json .` exits `0` with `"success": true`, `0` errors, `0` warnings, `0` directory findings, and `0` advice.
- Dual-host live probe symmetry (`L1`–`L4`):
	- Antigravity CLI (`test/verify-live.mjs`, `gemini-4-neon-xhigh`): `L1-golden-path`, `L2-unverified-reject-recovery`, `L3-bypass-stop-recovery`, `L4-readonly-frictionless` **4/4 pass** (`drifted: 0`, `error: 0`, `hookcallerPanics: 0`, `version: "1.0.0"`).
	- Claude Code (`claude 2.1.332`, `node scripts/setup.mjs doctor --live --json`): `exitCode: 0`, **`D1`–`D4`, `D6`–`D11`, and `L1`–`L4` all `pass`** (`D5` `unknown` only when no recent transcript contains a `<task-notification` sample; live `L3` verified task-notification parsing directly).
- Cross-family & independent audits:
	- `antiomh` cross-family council audit (`anthropic` `claude-opus-5-5` + `google` `gemini-4-neon-high`, `readonly_ok: true`, `P0: 0, P1: 1, P2: 9`): remediated the P1 stateful circuit-breaker bypass and 8 P2 hardening items (dominator hook wiring, `CLAUDE_PLUGIN_DATA` antigen routing, `maxDeltaBytes` cap, skipped `GENERIC` `resultOrdinal` parity, outside-workspace wildcard isolation, Landlock ABI>=2/3 `REFER`/`TRUNCATE`, persistent locked release-token store, and true-tail gate failure telemetry) with stacked regression tests.
	- Read-only `hstack-auditor` final audit (`ad02448..d8cc8ba`): returned **`[감사 판정: 통과]`** after remediating 4 first-pass findings.

### Earlier baseline and release notes (v0.5.1)

These numbers were measured at `v0.5.1` on `main` with Node `22.23.5` (expanded from the `v0.5.0` baseline of 166 suites / 1,299 tests, `v0.4.0` 166 suites / 1,280 tests, `v0.3.0` 162 suites / 1,136 tests, and `v0.2.0` 153 suites / 817 tests).

- Tiered unit, integration, and fault suites (`test/tiers.mjs`):
	- `fast` (`env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fast`): **354 pass / 0 fail** (26 files, 36 suites), including the pure bisection, `ddmin`, and AIMD step tests. `v0.5.1` moved the two real-engine batch tests to `full`, so `graph-batch.test.mjs` no longer drives the engine in this tier.
	- `full` (`env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs full`): **1,302 pass / 0 fail** (64 files, 166 suites), including `hstack:graph` v2.1 chained batches, prefix bisection, interaction repair, chain pin GC, the engine-level `K=5` AIMD test, and the `O-B-7` gate-command split, plus v2.0 worktree, private-index sealing, `merge-tree`, two-phase CAS publish, `land`, `release`, `gc --scope git`, WAL incremental root tracing, and all v1 and governance suites.
	- `fault` (`env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fault`): **79 pass / 0 fail** (7 files), including SIGKILL injection, the pending-publication `amend` regressions, stale `.lock` recovery, concurrent process claims, and 64-shard lossless fan-in.
- Strict manifest validation (both hosts): `agy plugin validate --strict --json .` exits `0` with `"findings": []` and `components: { agents: 3, hooks: 1, mcpServers: 1, rules: 1, sidecars: 0, skills: 3 }`. `claude plugin validate --strict --json .` exits `0` with `"success": true`, `0` errors, and `0` warnings.
- `hstack:graph` v2.1 (M3) independent audit: a read-only `hstack-auditor` session on Claude Code `2.1.332` (host-enforced `tools: Read, Glob, Grep`) reviewed `760a679..72b1a50` and returned `[감사 판정: 통과]`. No live batch session ran on either host for `v0.5.0`.
- `v0.5.1` patch (three fixes, no schema or WAL format change):
	1. `fast` tier: the two real-engine batch tests moved from `test/graph-batch.test.mjs` to the `full`-only `test/graph-batch-bisect.test.mjs`. At `v0.5.0` that file was the slowest in `fast`: 16 to 22 s against the 30 s file limit.
	2. `amend` during a pending publication: after `PublishIntended` is recorded, a patch that would invalidate an `integrating` node fails with `ERR_NOT_READY`. Run `integrate` or `resume` first, then patch. Before the fix, that `amend` discarded the candidate and every later `resume` and `integrate` failed as stale.
	3. Derived op IDs: a batch releases the worktrees of members after the first under `@hstack-worktree/m<i>/<opId>` instead of `<opId>/m<i>`, so a host can use both `X` and `X/m1`.
	4. Independent audit: a read-only `hstack-auditor` session on Claude Code `2.1.332` reviewed `18c1108..030e863` and returned `[감사 판정: 통과]`.
- Dual-host live session verification (measured at `v0.4.0`, `hstack:graph` v2.0 V1–V5 & independent audit): verified in isolated sessions across Agy `1.5.19` (isolated `HOME`/`PLUGIN_DATA`, real `invoke_subagent` with `Workspace: "inherit"`, `O-H-3` exit `65` inbox race and idempotent retry, `ERR_SCOPE_VIOLATION` rejection, diamond 2-parent merge chain, `gc --scope git`, `O-L-4` ignored-overlap block, and `ff-only` landing) and Claude Code `2.1.332` (`--plugin-dir`, real `Agent` without `isolation: "worktree"`, matching V1–V5 checks and hooks), plus `[감사 판정: 통과]` from read-only `hstack-auditor` reviews on both hosts.
- Governance live baselines (v0.2.0): Antigravity CLI (`test/verify-live.mjs`, `gemini-4-neon-xhigh`) passed `L1`, `L3`, `L5`, and `L16` `4/4` (`drifted: 0`, `hookcaller` panics `0`), and Claude Code (`claude --plugin-dir`, v2.1.332) verified C1–C4.
- Known limitations:
	1. In Claude Code headless mode (`claude -p`), interactive `AskUserQuestion` selection UI and interactive permission prompts cannot be clicked directly. Claude `AskUserQuestion` answer normalization (`toolUseResult.answers` and `"User has answered your questions: ..."`) is verified in `test/claude-transcript.test.mjs`.
	2. Claude Code writes `PreToolUse` `updatedInput` (including the one-use `_hstackContext` string) into its own session transcript (`hook_success.stdout`). The MCP server deletes the underlying token file immediately on redemption so replaying the recorded token always fails (`isError: true`), and `audit.jsonl` never logs the token.
	3. On platforms without an OS `flock` binary (such as Windows or minimal containers), stale session lock reclamation falls back to an inode-verified `.reclaim` guard file under zero-dependency Node.js 18+.
	4. **v1 write/integration cutoff:** `schemaVersion: 1` parallel `write` specs and `integrate` remain blocked in v2 with `ERR_V2_WRITE_INTEGRATION_NOT_ENABLED` (exit code `69`).
	5. **Opt-in batching & v2 revalidation:** batch integration is off by default (`Bmax: 1`, serial `B=1`) and needs `policy.integration.Bmax` set to `2`, `3`, or `4`. The `fault` tier has no kill-injection test for batch probes or batch resolution, and the engine-level `K=5` AIMD test runs only in `full`. `revalidate` is not supported on v2 runs.
	6. **Pre-existing `160000` gitlinks:** sealing fails closed (`ERR_SCOPE_VIOLATION`) on repositories whose base tree already contains `160000` gitlink entries.
	7. **Same-UID worker boundary:** `writeScope` and workspace-fallback directives are not OS sandboxes when workers share the user UID; untrusted workers require separate UID or container isolation.
	8. **Claude Code Bash shell environment:** Claude Code injects `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` into hooks and MCP servers rather than the Bash tool shell, so graph CLI calls in Claude Code must set them explicitly to match the hook/MCP data directory instead of falling back to `<workspace>/.hstack/graph`.
	9. **Agy auditor read-only enforcement:** unlike Claude Code's host-enforced `tools: Read, Glob, Grep`, Agy `hstack-auditor` enforces read-only behavior at the prompt/hook level; verify pre/post `git status` and `git diff --stat` equivalence when auditing on Agy.

See [Publishing guide](docs/PUBLISHING.md) for releases and [MIT License](LICENSE) for licensing.
