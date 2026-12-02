# Publish hstack to GitHub and Antigravity Marketplace

Return to the [English README](../README.md) or [Korean README](../README.ko.md) for architecture and usage details.

Use this guide to validate release `2.0.0`, push release tags to GitHub, and submit updates to the Antigravity Marketplace. Run every check in the validation checklist before tagging or pushing.

## Bundled components

Confirm that `plugin.json`, `.claude-plugin/plugin.json`, and the repository layout expose these components at version `2.0.0`.

| Component | Count | Paths |
| :--- | :--- | :--- |
| `rules` | 1 | `rules/AGENTS.md` |
| `hooks` | 1 | `hstack-guard` in `hooks.json` (`PreInvocation`, `PreToolUse`, `PostInvocation`, `Stop`) |
| `mcpServers` | 1 | `gate` in `mcp_config.json` (`scripts/mcp/server.mjs` exposing `verify_completion`, `manage_handoff`) |
| `agents` | 3 | `agents/hstack-auditor.md`, `agents/hstack-challenger.md`, `agents/hstack-worker.md` |
| `skills` | 2 | `skills/handoff/SKILL.md`, `skills/preflight/SKILL.md` |
| `assets` | 1 | `assets/logo.svg` (`256x256` square canvas with rounded badge padding) |

Dual-host Claude Code paths in `.claude-plugin/plugin.json` (`version: "2.0.0"`).

- `.claude-plugin/hooks.json` (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop` via `scripts/hooks/claude.mjs`)
- `.claude-plugin/mcp.json` (`gate` with `HSTACK_HOST=claude`, exposing `mcp__plugin_hstack_gate__verify_completion`, `mcp__plugin_hstack_gate__manage_handoff`)
- `.claude-plugin/agents/` (`hstack-auditor.md`, `hstack-challenger.md`, `hstack-worker.md`)
- `skills/` (registered on Claude Code as `hstack:handoff`, `hstack:preflight`)

Runtime modules under `scripts/` (Node.js 18+ ESM, zero external npm dependencies).

| Layer | Count | Modules |
| :--- | :--- | :--- |
| Core | 2 | `scripts/core/io.mjs`, `scripts/core/guard.mjs` |
| Host | 2 | `scripts/host/host.mjs`, `scripts/hooks/claude.mjs` |
| Governance | 5 | `scripts/governance/constants.mjs`, `scripts/governance/fact-ledger.mjs`, `scripts/governance/handoff-store.mjs`, `scripts/governance/decide-gate.mjs`, `scripts/governance/tree-receipt.mjs` |
| Hooks and MCP | 6 | `scripts/prompt-router.mjs`, `scripts/pre-tool-use.mjs`, `scripts/pre-tool-gate.mjs`, `scripts/post-invocation.mjs`, `scripts/stop.mjs`, `scripts/mcp/server.mjs` |
| Setup | 1 | `scripts/setup.mjs` |

## Known limitations

- Headless `--json-schema` runs are not gated.
- Changes inside nested git submodules are not detected in the worktree fingerprint.
- `verify_completion` rejects issuing a receipt if verification commands modify git-tracked files.
- Abandoned conversation `git-objects/<sha>/` directories remain until the next turn starts.
- Worker Stop hooks are also judged against the root baseline, blocking workers that try to exit with unverified changes.
- Antigravity parents do not automatically treat worker messages as worker completion; a parent closing via `verify_completion` directly must cite inspected modified files, whereas parent verification is not needed once the worker obtains a receipt for the current worktree.

## Pre-publish validation checklist

Run every check from the repository root before pushing `main` or a release tag.

1. Run all three test tiers and confirm zero failures.

   ```sh
   env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fast
   env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs full
   env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fault
   ```

2. Run strict Antigravity plugin validation and confirm exit code `0`, `"findings": []`, and `skills: 2`.

   ```sh
   agy plugin validate --strict --json .
   ```

3. Run strict Claude Code plugin validation.

   ```sh
   claude plugin validate --strict --json .
   ```

4. Run the doctor check in live mode and confirm `15/15` passing checks (`D1~D11` static + `L1~L4` live).

   ```sh
   node scripts/setup.mjs doctor --live
   ```

5. Confirm that `"version"` in `plugin.json` and `.claude-plugin/plugin.json` matches `SERVER_INFO.version` (`"2.0.0"`) in `scripts/mcp/server.mjs`.
6. Confirm that `assets/logo.svg` uses `viewBox="0 0 256 256"` and outer padding (`x="26" y="26" width="204" height="204"`).
7. Confirm that no untracked or temporary files are staged, and that all modules under `rules/`, `agents/`, `skills/`, `scripts/`, and `.claude-plugin/` are tracked.

   ```sh
   git status --short
   git ls-files rules/ agents/ skills/ scripts/ .claude-plugin/
   ```

## Confirm required manifest fields

Verify that `plugin.json` contains every required Antigravity Marketplace field before publishing.

| Field | Current value | Requirement |
| :--- | :--- | :--- |
| `name` | `"hstack"` | Lowercase plugin slug. |
| `displayName` | `"hstack"` | Human-readable title shown in the Marketplace listing. |
| `description` | One-sentence summary | Clear statement of what the plugin does. |
| `version` | `"2.0.0"` | Semantic version matching the GitHub release tag. |
| `logo` | `"assets/logo.svg"` | Relative path to a 1:1 square icon with padding. |
| `license` | `"MIT"` | License identifier matching `LICENSE`. |
| `homepage` | `"https://github.com/hs1662/hstack"` | Public repository URL. |
| `repository` | `"https://github.com/hs1662/hstack"` | Public GitHub repository URL. |
| `suggestedPrompts` | 3 Korean prompts | Example prompts displayed on the Marketplace detail page. |
| `author` | `{ "name": "hs1662", "url": "https://github.com/hs1662" }` | Author name and `https://` profile URL. |

## Push to GitHub and validate remotely

1. Create an annotated tag matching `"version"` in `plugin.json`.

   ```sh
   git tag -a v2.0.0 -m "Release v2.0.0"
   ```

2. Push `main` and the release tag with a fast-forward push.

   ```sh
   git push origin main v2.0.0
   ```

3. Validate the published GitHub repository directly with Antigravity CLI and confirm exit code `0` with `"findings": []`.

   ```sh
   agy plugin validate --strict --json https://github.com/hs1662/hstack
   ```

4. Optionally create a GitHub Release for the tag.

   ```sh
   gh release create v2.0.0 --title "hstack v2.0.0" --generate-notes
   ```

## Submit to the Antigravity Marketplace

1. Open the [Antigravity Marketplace intake form](https://forms.gle/2EX5RFYPoJe1UgxR9).
2. Enter `https://github.com/hs1662/hstack` as the repository URL and match the submitted version to `"version"` in `plugin.json` (`2.0.0`).
3. Confirm that `plugin.json`, `hooks.json`, `mcp_config.json`, `.claude-plugin/`, `rules/AGENTS.md`, `agents/`, `skills/`, `scripts/`, `assets/logo.svg`, `README.md`, and `README.ko.md` are committed on `main` and pass `agy plugin validate --strict --json https://github.com/hs1662/hstack`.
4. Rerun `env -u PLUGIN_DATA -u PLUGIN_ROOT node test/tiers.mjs fast`, `full`, `fault`, `agy plugin validate --strict --json .`, `claude plugin validate --strict --json .`, and `node scripts/setup.mjs doctor --live` before pushing follow-up commits.
