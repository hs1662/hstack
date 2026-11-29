import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { judgeReceipt } from "../scripts/ham/receipt.mjs";
import { readRuns } from "../scripts/ham/runs.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { handlePostToolUse } from "../scripts/post-tool-use.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";

const sessionId = "4c0ffee0-aaaa-4bbb-8ccc-000000000001";
const command = "node --test test/api.test.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hstack-ham-runs-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const planDir = join(dataDir, "ham", "plans", sessionId);
  mkdirSync(planDir, { recursive: true });
  writeFileSync(join(planDir, "0.json"), JSON.stringify({ planId: "hp_00000000000000aa", root, tier: 1,
    oracles: [{ unit: "api", key: "k", commandLine: command, expect: "red", oracleScope: ["test/api.test.mjs"] }] }));
  const transcriptPath = join(root, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, `${JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "고쳐" } })}\n`);
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  Object.assign(process.env, { CLAUDE_PLUGIN_DATA: dataDir, CLAUDE_PLUGIN_ROOT: join(root, "plugin"), HSTACK_AUTONOMY_MODE: "off" });
  const claude = (event, extra) => handleClaude(JSON.stringify({ session_id: sessionId, transcript_path: transcriptPath, cwd: root,
    hook_event_name: event, ...extra }), event);
  return { root, dataDir, claude, runs: () => readRuns(dataDir, sessionId).map(({ kind, oracleKeys, ok, via }) => ({ kind, oracleKeys, ok, via })) };
}

test("P13 a Claude oracle run pairs by tool_use_id and records the host's success or failure", (t) => {
  const f = fixture(t);
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_a" });
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command: "git status" }, tool_use_id: "toolu_b" });
  f.claude("PostToolUseFailure", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_a", error: "Exit code 1" });
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_c" });
  f.claude("PostToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_c", tool_response: { stdout: "ok" } });
  assert.deepEqual(f.runs(), [
    { kind: "oracle_start", oracleKeys: ["k"], ok: undefined, via: undefined },
    { kind: "oracle_end", oracleKeys: ["k"], ok: false, via: undefined },
    { kind: "oracle_start", oracleKeys: ["k"], ok: undefined, via: undefined },
    { kind: "oracle_end", oracleKeys: ["k"], ok: true, via: undefined },
  ]);
});

test("F23 a background oracle run and a non-read-only shell call are writes, not measurements", (t) => {
  const f = fixture(t);
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command, run_in_background: true }, tool_use_id: "toolu_bg" });
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command: "sed -i 's/1/2/' src/api.mjs" }, tool_use_id: "toolu_sed" });
  assert.deepEqual(f.runs().map((r) => r.kind), ["write", "write"]);
});

test("an interrupted Claude run is not a pass, and an Agy error field marks a failure", (t) => {
  const f = fixture(t);
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_i" });
  f.claude("PostToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_i", tool_response: { interrupted: true } });
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_j" });
  assert.deepEqual(handlePostToolUse(JSON.stringify({ hookEventName: "PostToolUse", conversationId: sessionId, cwd: f.root,
    toolCall: { id: "toolu_j", name: "run_command", args: { CommandLine: command } }, error: "exit status 1" }), { dataDir: f.dataDir }), {});
  assert.deepEqual(f.runs().filter((r) => r.kind === "oracle_end").map((r) => r.ok), [false, false]);
});

test("a Claude oracle run the user sent to the background has not finished, so it is not a pass", (t) => {
  const f = fixture(t);
  for (const [id, response] of [["toolu_bg1", { backgroundTaskId: "bg_1" }], ["toolu_bg2", { backgroundedByUser: true }]]) {
    f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: id });
    f.claude("PostToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: id, tool_response: response });
  }
  assert.deepEqual(f.runs().filter((r) => r.kind === "oracle_end").map((r) => r.ok), [false, false]);
});


test("an Agy oracle run pairs PreToolUse and PostToolUse by toolCall.id, and only from the repository root", (t) => {
  const f = fixture(t);
  const options = { dataDir: f.dataDir, ledger: { transcriptAvailable: true, sessionRole: "main" }, governanceConfig: { autonomyMode: "off" } };
  const pre = (id, args) => handlePreToolGate(JSON.stringify({ hookEventName: "PreToolUse", conversationId: sessionId, cwd: f.root,
    toolCall: { id, name: "run_command", args: { CommandLine: command, ...args } } }), options);
  const post = (id, error) => handlePostToolUse(JSON.stringify({ hookEventName: "PostToolUse", conversationId: sessionId, cwd: f.root,
    toolCall: { id, name: "run_command", args: { CommandLine: command } }, ...(error ? { error } : {}) }), { dataDir: f.dataDir });
  pre("agy-1", {});
  pre("agy-2", { Cwd: "/tmp" });
  post("agy-1");
  assert.deepEqual(f.runs().map((r) => [r.kind, r.ok]), [["oracle_start", undefined], ["write", undefined], ["oracle_end", true]]);
});

test("a start that never ended does not void the runs after it", (t) => {
  const f = fixture(t);
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_lost" });
  f.claude("PreToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_ok" });
  f.claude("PostToolUse", { tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_ok", tool_response: {} });
  const runs = readRuns(f.dataDir, sessionId);
  const plan = { planId: "hp_00000000000000aa", tier: 1, quark: { units: [{ id: "api", writeScope: ["src/api.mjs"] }] },
    oracles: [{ unit: "api", key: "k", commandLine: command, expect: "red", oracleScope: ["test/api.test.mjs"] }] };
  const pin = { kind: "pin", unit: "api", oracleKey: "k", oracleDigest: "d", line: -1 };
  const withTree = runs.map((r) => (r.kind === "oracle_end" ? { ...r, tree: "T" } : r));
  const receipt = judgeReceipt({ plan, runs: [pin, ...withTree], changed: [], digests: { k: "d" }, tree: "T" });
  assert.equal(receipt.verdict, "PASS");
});
