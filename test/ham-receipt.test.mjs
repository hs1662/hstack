import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { judgeReceipt } from "../scripts/ham/receipt.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { recordHamOracleEnd } from "../scripts/post-tool-use.mjs";

for (const key of ["CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA", "PLUGIN_ROOT", "PLUGIN_DATA", "HSTACK_HOST"]) delete process.env[key];

// A tier 2 plan with one red oracle, judged on hand-written run lines.
const planOf = (tier = 2, expect = "red") => ({
  planId: "hp_0000000000000001", tier,
  quark: { units: [{ id: "api", writeScope: ["src/api.mjs"], gateArgv: ["node", "--test", "test/api.test.mjs"], oracleScope: ["test/api.test.mjs"], expect }] },
  oracles: [{ unit: "api", key: "k", commandLine: "node --test test/api.test.mjs", expect, oracleScope: ["test/api.test.mjs"] }],
});
let line = 0;
const pin = () => ({ kind: "pin", unit: "api", oracleKey: "k", oracleDigest: "d1", line: line++ });
const write = () => ({ kind: "write", line: line++ });
const run = (ok) => {
  const start = { kind: "oracle_start", unit: "api", oracleKey: "k", line: line++ };
  return [start, { kind: "oracle_end", unit: "api", oracleKey: "k", startLine: start.line, ok, tree: ok ? "T" : null, line: line++ }];
};
const judge = (runs, { plan = planOf(), changed = ["src/api.mjs"], digest = "d1", tree = "T" } = {}) =>
  judgeReceipt({ plan, runs, changed, digests: { k: digest }, tree });

test("P8 pin, red, write, green on an unchanged oracle passes", () => {
  assert.equal(judge([pin(), ...run(false), write(), ...run(true)]).verdict, "PASS");
});

test("each receipt row rejects its own false completion", () => {
  assert.equal(judge([write(), ...run(true)]).verdict, "NOT_PINNED");
  assert.equal(judge([pin(), write()]).verdict, "NO_RUN");
  assert.equal(judge([pin(), ...run(false), write(), ...run(true), ...run(false)]).verdict, "FAIL");
  assert.equal(judge([pin(), ...run(false), ...run(true), write()]).verdict, "STALE", "F11");
  assert.equal(judge([pin(), ...run(false), write(), ...run(true)], { digest: "d2" }).verdict, "ORACLE_MUTATED", "F9");
  assert.equal(judge([pin(), write(), ...run(true)]).verdict, "NO_RED", "F10");
  assert.equal(judge([pin(), write(), ...run(true)], { plan: planOf(2, "green") }).verdict, "NO_BASELINE", "F24");
  assert.equal(judge([pin(), ...run(false), write(), ...run(true)], { changed: ["src/api.mjs", "src/other.mjs"] }).verdict, "SCOPE_DRIFT", "F8");
});

test("a green unit passes on a baseline before its first write", () => {
  assert.equal(judge([pin(), ...run(true), write(), ...run(true)], { plan: planOf(2, "green") }).verdict, "PASS");
});

test("F7 a tier 1 plan that changed two code files is observed as tier 2", () => {
  const receipt = judge([pin(), write(), ...run(true)], { plan: planOf(1), changed: ["src/api.mjs", "src/api-util.mjs"] });
  assert.deepEqual(receipt.tier, { declared: 1, observed: 2 });
});

test("F28 two overlapping starts of one oracle void both runs", () => {
  const head = [pin(), ...run(false), write()];
  const a = { kind: "oracle_start", unit: "api", oracleKey: "k", line: line++ };
  const b = { kind: "oracle_start", unit: "api", oracleKey: "k", line: line++ };
  const runs = [...head, a, b, { kind: "oracle_end", unit: "api", oracleKey: "k", startLine: a.line, ok: true, tree: "T", line: line++ },
    { kind: "oracle_end", unit: "api", oracleKey: "k", startLine: b.line, ok: true, tree: "T", line: line++ }];
  assert.equal(judge(runs).verdict, "NO_RUN");
});

test("a plan without oracles cannot certify a code change", () => {
  const plan = { ...planOf(1), oracles: [], quark: { units: [{ id: "api", writeScope: ["src/api.mjs"] }] } };
  assert.equal(judge([write()], { plan }).verdict, "NO_ORACLE");
  assert.equal(judge([write()], { plan, changed: ["README.md"] }).verdict, "SCOPE_DRIFT");
});

test("Tier 3 run receipt requires both completed accepted tip and a landed head", () => {
  const plan = planOf(3);
  const baseRun = { id: "ham-1", status: "completed", accepted: "a".repeat(40), landed: "a".repeat(40), mode: "branch", units: { accepted: 1 }, rounds: 1 };
  assert.equal(judgeReceipt({ plan, runs: [], changed: ["src/api.mjs"], digests: {}, tree: "T", run: { ...baseRun, status: "held" } }).verdict, "RUN_INCOMPLETE");
  assert.equal(judgeReceipt({ plan, runs: [], changed: ["src/api.mjs"], digests: {}, tree: "T", run: { ...baseRun, accepted: null } }).verdict, "RUN_INCOMPLETE");
  assert.equal(judgeReceipt({ plan, runs: [], changed: ["src/api.mjs"], digests: {}, tree: "T", run: { ...baseRun, landed: null, mode: null } }).verdict, "NOT_LANDED");
  assert.equal(judgeReceipt({ plan, runs: [], changed: ["src/api.mjs"], digests: {}, tree: "T", run: baseRun }).verdict, "PASS");
});

// End to end through a real repository, the hooks, and the server handler.
function repo(t) {
  const root = mkdtempSync(join(tmpdir(), "hstack-receipt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sh = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  sh("init", "-q");
  sh("config", "user.email", "t@e.com");
  sh("config", "user.name", "t");
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "src/api.mjs"), "export const x = 1;\n");
  writeFileSync(join(root, "test/api.test.mjs"), "import 'node:test';\n");
  sh("add", ".");
  sh("commit", "-qm", "init");
  const sessionId = "8b1f7c2e-1111-4222-8333-944455556666";
  const transcriptPath = join(root, ".git", `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, `${JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "ham으로 고쳐" } })}\n`);
  const dataDir = join(root, ".git", "hstack-data");
  const handle = createMcpServerHandler({ dataDir });
  const session = { conversationId: sessionId, transcriptPath, cwd: root };
  const callTool = async (name, args) => (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: { ...args, _session: session } } })).result.content[0].text;
  const gateOptions = { dataDir, ledger: { transcriptAvailable: true, sessionRole: "main", turnStartStepIndex: 0 }, governanceConfig: { autonomyMode: "off" } };
  const shell = (command, id) => handlePreToolGate(JSON.stringify({ hookEventName: "PreToolUse", conversationId: sessionId, cwd: root, transcriptPath,
    toolCall: { id, name: "run_command", args: { CommandLine: command } } }), gateOptions);
  const edit = (path, content) => {
    handlePreToolGate(JSON.stringify({ hookEventName: "PreToolUse", conversationId: sessionId, cwd: root, transcriptPath,
      toolCall: { id: `w-${path}`, name: "write_file", args: { Path: join(root, path), CodeContent: content } } }), gateOptions);
    writeFileSync(join(root, path), content);
  };
  const oracleCmd = (command, ok, id) => {
    shell(command, id);
    recordHamOracleEnd({ conversationId: sessionId, cwd: root, toolUseId: id, ok, dataDir });
  };
  const oracle = (ok, id) => oracleCmd("node --test test/api.test.mjs", ok, id);
  const verify = () => callTool("verify_completion", { modified_files: [], inspected_files: [], verification_runs: [], unverified_scope: [],
    self_assessment: "계획한 단위를 고치고 오라클을 확인했습니다." });
  // A Write the transcript recorded before any plan existed, so no hook wrote a run line for it.
  const transcriptWrite = (path, content) => {
    writeFileSync(join(root, path), content);
    const id = `toolu_pre_${path.replace(/\W/g, "_")}`;
    fs.appendFileSync(transcriptPath, [
      { type: "assistant", sessionId, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Write", input: { file_path: join(root, path), content } }] } },
      { type: "user", sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "File created" }] } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  };
  const record = (id, name, input, result) => fs.appendFileSync(transcriptPath, [
    { type: "assistant", sessionId, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } },
    { type: "user", sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result }] } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const transcriptWriteAt = (path, content) => {
    writeFileSync(path, content);
    record(`toolu_at_${path.replace(/\W/g, "_")}`, "Write", { file_path: path, content }, "File created");
  };
  const transcriptShell = (command) => record(`toolu_sh_${command.replace(/\W/g, "_")}`, "Bash", { command }, "ok");
  return { root, callTool, edit, oracle, oracleCmd, verify, shell, transcriptWrite, transcriptWriteAt, transcriptShell };
}
const unit = { id: "api", writeScope: ["src/api.mjs"], gateArgv: ["node", "--test", "test/api.test.mjs"], oracleScope: ["test/api.test.mjs"] };

test("E11 F12 a planned tier 1 turn passes only on its receipt, and dropping arguments cannot reach the transcript checks", async (t) => {
  const r = repo(t);
  assert.match((await r.callTool("ham_plan", { action: "plan", quark: { goal: "x를 2로 바꾼다", units: [unit] } })).split("\n")[0], /tier=1 /);
  r.edit("src/api.mjs", "export const x = 2;\n");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 NO_RUN /);
  r.oracle(true, "t1");
  const passed = await r.verify();
  assert.match(passed.split("\n")[0], /^HSTACK-RECEIPT v1 PASS [0-9a-f]{64}$/);
  assert.equal(passed.split("\n")[1], "[완료 검증 통과]");
  assert.ok(Buffer.byteLength(passed, "utf8") <= 2048);
  writeFileSync(join(r.root, "test/api.test.mjs"), "// weakened\n");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 STALE /, "edited after the pass");
  r.oracle(true, "t1b");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 ORACLE_MUTATED /, "passed again on the weakened oracle");
});

test("F25 pins are budgeted and a green unit cannot be pinned again after a write", async (t) => {
  const r = repo(t);
  const units = [{ ...unit, expect: "green" }, { ...unit, id: "cli", writeScope: ["src/cli.mjs"], gateArgv: ["node", "--test", "test/cli.test.mjs"], oracleScope: ["test/cli.test.mjs"] }];
  assert.match((await r.callTool("ham_plan", { action: "plan", quark: { goal: "나눈다", units } })).split("\n")[0], /tier=2 /);
  assert.match((await r.callTool("ham_plan", { action: "pin", unit: "api" })).split("\n")[0], /pinned=api$/);
  r.edit("src/api.mjs", "export const x = 3;\n");
  assert.match((await r.callTool("ham_plan", { action: "pin", unit: "api" })).split("\n")[0], /error=ERR_HAM_REPIN_AFTER_WRITE$/);
  assert.match((await r.callTool("ham_plan", { action: "pin", unit: "cli" })).split("\n")[0], /pinned=cli$/);
  assert.match((await r.callTool("ham_plan", { action: "pin", unit: "cli" })).split("\n")[0], /pinned=cli$/);
  assert.match((await r.callTool("ham_plan", { action: "pin", unit: "cli" })).split("\n")[0], /error=ERR_HAM_PIN_BUDGET$/);
});

test("F19 F23 only the exact foreground command line is a measurement; anything else is a write", async (t) => {
  const r = repo(t);
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
  r.edit("src/api.mjs", "export const x = 2;\n");
  for (const command of ["node --test test/api.test.mjs | tail -5", "cd . && node --test test/api.test.mjs", "CI=1 node --test test/api.test.mjs"]) {
    r.shell(command, `x-${command}`);
  }
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 NO_RUN /);
  r.oracle(true, "t2");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 PASS /);
});

test("a replan keeps the turn's base tree, plan id, pins, and receipt mode", async (t) => {
  const r = repo(t);
  const firstLine = (text) => text.split("\n")[0];
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.oracle(true, "p1");
  writeFileSync(join(r.root, "test/api.test.mjs"), "// weakened\n");
  // Same quark again: the tier 1 pin from the first plan stays, so the weakened oracle is still caught.
  assert.match(firstLine(await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } })), /budget=2\/3$/);
  r.oracle(true, "p2");
  assert.match(firstLine(await r.verify()), /^HSTACK-RECEIPT v1 ORACLE_MUTATED /);
  // An empty replan cannot drop the turn back to the transcript checks.
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [] } });
  assert.match(firstLine(await r.verify()), /^HSTACK-RECEIPT v1 (NO_ORACLE|SCOPE_DRIFT) /);
});

test("a green unit stays unpinnable after a write even across a replan", async (t) => {
  const r = repo(t);
  const quark = { goal: "x", units: [{ ...unit, expect: "green" }, { ...unit, id: "cli", writeScope: ["src/cli.mjs"], gateArgv: ["node", "--test", "test/cli.test.mjs"], oracleScope: ["test/cli.test.mjs"] }] };
  await r.callTool("ham_plan", { action: "plan", quark });
  await r.callTool("ham_plan", { action: "pin", unit: "api" });
  r.edit("src/api.mjs", "export const x = 3;\n");
  await r.callTool("ham_plan", { action: "plan", quark });
  assert.match((await r.callTool("ham_plan", { action: "pin", unit: "api" })).split("\n")[0], /error=ERR_HAM_REPIN_AFTER_WRITE$/);
});

test("a change after the passing run that no hook saw still makes the receipt stale", async (t) => {
  const r = repo(t);
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.oracle(true, "s1");
  writeFileSync(join(r.root, "src/api.mjs"), "export const x = 9;\n");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 STALE /);
});

test("renaming a unit in a replan cannot re-pin its oracle on a weakened test", async (t) => {
  const r = repo(t);
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
  r.edit("src/api.mjs", "export const x = 2;\n");
  writeFileSync(join(r.root, "test/api.test.mjs"), "// weakened\n");
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [{ ...unit, id: "api2" }] } });
  r.oracle(true, "r1");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 ORACLE_MUTATED /);
});

test("an oracle first seen after a write stays unpinned in tier 1", async (t) => {
  const r = repo(t);
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
  r.edit("src/api.mjs", "export const x = 2;\n");
  writeFileSync(join(r.root, "test/api.test.mjs"), "// weakened\n");
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [{ ...unit, gateArgv: ["node", "--test", "test/api.test.mjs", "--x"] }] } });
  r.shell("node --test test/api.test.mjs --x", "n1");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 NOT_PINNED /);
});

test("a green oracle pinned after a write never gets a baseline, renamed or not", async (t) => {
  const r = repo(t);
  const green = { ...unit, expect: "green" };
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [green, { ...unit, id: "cli", writeScope: ["src/cli.mjs"], gateArgv: ["node", "--test", "test/cli.test.mjs"], oracleScope: ["test/cli.test.mjs"] }] } });
  r.edit("src/api.mjs", "export const x = 2;\n");
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [{ ...green, id: "api2" }], signals: { stateMachine: true } } });
  assert.match((await r.callTool("ham_plan", { action: "pin" })).split("\n")[0], /pinned=api2$/);
  r.oracle(true, "g1");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 NO_BASELINE /);
});

test("the skill order passes: green pinned and run before any write, red pinned after its test is written", async (t) => {
  const r = repo(t);
  const cli = { ...unit, id: "cli", writeScope: ["src/cli.mjs"], gateArgv: ["node", "--test", "test/cli.test.mjs"], oracleScope: ["test/cli.test.mjs"] };
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [{ ...unit, expect: "green" }, cli] } });
  await r.callTool("ham_plan", { action: "pin", unit: "api" });
  r.oracleCmd("node --test test/api.test.mjs", true, "a1");
  r.edit("test/cli.test.mjs", "// red until src/cli.mjs exists\n");
  await r.callTool("ham_plan", { action: "pin", unit: "cli" });
  r.oracleCmd("node --test test/cli.test.mjs", false, "c1");
  r.edit("src/cli.mjs", "export const y = 1;\n");
  r.oracleCmd("node --test test/cli.test.mjs", true, "c2");
  r.oracleCmd("node --test test/api.test.mjs", true, "a2");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 PASS /);
});

test("one run of a shared command line measures every oracle that uses it", async (t) => {
  const r = repo(t);
  const npm = ["node", "--test"];
  const units = [{ ...unit, gateArgv: npm }, { ...unit, id: "cli", writeScope: ["src/cli.mjs"], gateArgv: npm, oracleScope: ["test/cli.test.mjs"] }];
  writeFileSync(join(r.root, "test/cli.test.mjs"), "import 'node:test';\n");
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units, signals: { schema: true } } });
  await r.callTool("ham_plan", { action: "pin" });
  r.oracleCmd("node --test", false, "s1");
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.edit("src/cli.mjs", "export const y = 2;\n");
  r.oracleCmd("node --test", true, "s2");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 PASS /);
});

test("an oracle scope that covers the implementation cannot launder a green baseline taken after the edit", async (t) => {
  const r = repo(t);
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
  r.edit("src/api.mjs", "export const x = 2;\n");
  const laundered = { id: "api2", expect: "green", writeScope: ["src/other.mjs"], gateArgv: ["node", "--test", "test/api.test.mjs"], oracleScope: ["test/api.test.mjs", "src/api.mjs"] };
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [laundered], signals: { stateMachine: true } } });
  await r.callTool("ham_plan", { action: "pin", unit: "api2" });
  r.oracle(true, "l1");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 NO_BASELINE /);
});


test("a turn that already wrote in the repository cannot open a plan, so it is judged by the transcript checks", async (t) => {
  const r = repo(t);
  r.transcriptWrite("src/api.mjs", "export const x = 2;\n");
  assert.match((await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } })).split("\n")[0], /error=ERR_HAM_WRITES_BEFORE_PLAN$/);
  assert.doesNotMatch((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT/);
});

test("a write outside the repository does not block the plan", async (t) => {
  const r = repo(t);
  const outside = fs.mkdtempSync(join(tmpdir(), "hstack-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  r.transcriptWriteAt(join(outside, "notes.md"), "메모\n");
  assert.match((await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } })).split("\n")[0], /tier=1 /);
});

test("a shell call that may have written before the plan blocks it", async (t) => {
  const r = repo(t);
  r.transcriptShell("sed -i 's/1/2/' src/other.mjs");
  assert.match((await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } })).split("\n")[0], /error=ERR_HAM_WRITES_BEFORE_PLAN$/);
});

test("under a passing receipt, an edit the transcript recorded must still be reported", async (t) => {
  const r = repo(t);
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
  r.transcriptWrite("src/api.mjs", "export const x = 2;\n");
  r.oracle(true, "r4");
  const unreported = (await r.verify()).split("\n");
  assert.match(unreported[0], /^HSTACK-RECEIPT v1 PASS /);
  assert.equal(unreported[1], "[검증 반려]");
  const reported = await r.callTool("verify_completion", { modified_files: ["src/api.mjs"], inspected_files: [], verification_runs: [],
    unverified_scope: [], self_assessment: "계획한 단위를 고치고 오라클을 확인했습니다." });
  assert.equal(reported.split("\n")[1], "[완료 검증 통과]");
});

test("a work tree holding a nested repository cannot produce a passing receipt", async (t) => {
  const r = repo(t);
  const nested = join(r.root, "vendor");
  mkdirSync(nested);
  const sh = (...args) => execFileSync("git", ["-C", nested, ...args], { stdio: "ignore" });
  sh("init", "-q");
  writeFileSync(join(nested, "lib.mjs"), "export const y = 1;\n");
  sh("add", ".");
  sh("-c", "user.email=t@e.com", "-c", "user.name=t", "commit", "-qm", "nested");
  await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.oracle(true, "n1");
  writeFileSync(join(nested, "lib.mjs"), "export const y = 9;\n");
  assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 RECEIPT_ERROR /);
});

test("a tracked oracle file that an ignore rule matches cannot be weakened under a passing receipt", async (t) => {
  for (const rule of [".gitignore", ".git/info/exclude"]) {
    const r = repo(t);
    writeFileSync(join(r.root, rule), "test/\n");
    await r.callTool("ham_plan", { action: "plan", quark: { goal: "x", units: [unit] } });
    r.edit("src/api.mjs", "export const x = 2;\n");
    writeFileSync(join(r.root, "test/api.test.mjs"), "// weakened\n");
    r.oracle(true, "i1");
    assert.match((await r.verify()).split("\n")[0], /^HSTACK-RECEIPT v1 ORACLE_MUTATED /, rule);
  }
});
