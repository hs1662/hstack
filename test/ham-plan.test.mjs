import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HAM_TOOL_NAME } from "../scripts/governance/constants.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";

for (const key of ["CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA", "PLUGIN_ROOT", "PLUGIN_DATA", "HSTACK_HOST"]) delete process.env[key];

const sessionId = "5d2c5f0e-3b1a-4c8e-9f00-aa11bb22cc33";
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "hstack-ham-plan-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const transcriptPath = join(cwd, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, `${JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "/ham-mode 결제 분리" } })}\n`);
  const dataDir = join(cwd, "data");
  const handle = createMcpServerHandler({ dataDir });
  const call = async (args) => {
    const res = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "ham_plan", arguments: { ...args, _session: { conversationId: sessionId, transcriptPath, cwd } } } });
    return res.result.content[0].text;
  };
  return { cwd, dataDir, transcriptPath, call, planDir: join(dataDir, "ham", "plans", sessionId) };
}
const unit = (id, extra = {}) => ({ id, writeScope: [`src/${id}.mjs`], gateArgv: ["node", "--test", `test/${id}.test.mjs`],
  oracleScope: [`test/${id}.test.mjs`], ...extra });
const plan = (units) => ({ action: "plan", quark: { goal: "결제 모듈을 나눈다", units } });
const HEAD_RE = /^HAM-PLAN v1 tier=[0-3] plan=hp_[0-9a-f]{16} budget=[1-3]\/3$/;

test("a valid plan answers with the fixed first line and stores one plan file for the turn", async (t) => {
  const f = fixture(t);
  const text = await f.call(plan([unit("api")]));
  assert.match(text.split("\n")[0], HEAD_RE);
  assert.ok(text.includes("- 오라클 api: node --test test/api.test.mjs"));
  const stored = JSON.parse(readFileSync(join(f.planDir, "0.json"), "utf8"));
  assert.equal(stored.tier, 1);
  assert.equal(stored.attempts, 1);
  assert.deepEqual(stored.oracles.map((o) => o.commandLine), ["node --test test/api.test.mjs"]);
});

test("E9 schema errors return the error line and store nothing", async (t) => {
  const f = fixture(t);
  for (const bad of [
    { goal: "가".repeat(6000), units: [unit("api")] },
    { goal: "x", units: Array.from({ length: 17 }, (_, i) => unit(`u${i}`)) },
    { goal: "x", units: [unit("api", { writeScope: ["../etc/passwd"] })] },
    { goal: "x", units: [unit("api", { oracleScope: ["src/api.mjs"] })] },
    { goal: "x", units: [{ ...unit("api"), oracleScope: undefined }] },
  ]) {
    const text = await f.call({ action: "plan", quark: bad });
    assert.equal(text.split("\n")[0], "HAM-PLAN v1 error=ERR_HAM_SCHEMA", text);
  }
  assert.equal(existsSync(f.planDir), false);
  assert.equal((await f.call({ action: "converge" })).split("\n")[0], "HAM-PLAN v1 error=ERR_HAM_ARGS");
  assert.equal((await f.call({ action: "pin" })).split("\n")[0], "HAM-PLAN v1 error=ERR_HAM_NO_PLAN");
});

test("E11 the response stays under 2,048 bytes for sixteen long units", async (t) => {
  const f = fixture(t);
  const long = (i) => unit(`unit-${i}-${"x".repeat(20)}`, { gateArgv: ["node", "--test", `test/${"y".repeat(150)}-${i}.test.mjs`],
    oracleScope: [`test/${"y".repeat(150)}-${i}.test.mjs`], writeScope: [`src/m${i}.mjs`], estimatedMinutes: 5 });
  const text = await f.call(plan(Array.from({ length: 16 }, (_, i) => long(i))));
  assert.match(text.split("\n")[0], HEAD_RE);
  assert.ok(Buffer.byteLength(text, "utf8") <= 2048, `${Buffer.byteLength(text, "utf8")} bytes`);
});

test("the fourth plan in a turn is refused with the last tier", async (t) => {
  const f = fixture(t);
  for (let i = 1; i <= 3; i++) assert.ok((await f.call(plan([unit("api")]))).split("\n")[0].endsWith(`budget=${i}/3`));
  const fourth = (await f.call(plan([unit("api"), unit("cli")]))).split("\n")[0];
  assert.match(fourth, /^HAM-PLAN v1 tier=1 plan=hp_[0-9a-f]{16} budget=3\/3 error=ERR_HAM_BUDGET$/);
});

test("F21 read-only review sessions cannot plan, and planning never runs a command", async (t) => {
  const f = fixture(t);
  const stdin = JSON.stringify({ hookEventName: "PreToolUse", conversationId: sessionId, cwd: f.cwd, transcriptPath: f.transcriptPath,
    toolCall: { name: HAM_TOOL_NAME, args: { action: "plan" } } });
  for (const sessionRole of ["auditor", "challenger"]) {
    assert.equal(handlePreToolGate(stdin, { ledger: { transcriptAvailable: true, sessionRole } }).decision, "deny", sessionRole);
  }
  assert.equal(handlePreToolGate(stdin, { ledger: { transcriptAvailable: true, sessionRole: "main" } }).decision, "auto_approve");
  const marker = join(f.cwd, "ran");
  const text = await f.call(plan([unit("api", { gateArgv: ["sh", "-c", `touch ${marker}`] })]));
  assert.match(text.split("\n")[0], HEAD_RE);
  assert.equal(existsSync(marker), false);
});

const serverPath = fileURLToPath(new URL("../scripts/mcp/server.mjs", import.meta.url));

test("the packaged stdio server plans with its own data directory and holds the turn budget under parallel calls", async (t) => {
  const f = fixture(t);
  const pluginData = join(f.cwd, "plugin-data");
  const lines = Array.from({ length: 5 }, (_, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "ham_plan", arguments: { ...plan([unit("api")]), _session: { conversationId: sessionId, transcriptPath: f.transcriptPath, cwd: f.cwd } } } }));
  const stdout = await new Promise((resolve, reject) => {
    const proc = execFile(process.execPath, [serverPath], { cwd: f.cwd, timeout: 15000,
      env: { ...process.env, PLUGIN_DATA: pluginData } }, (error, out) => (error ? reject(error) : resolve(out)));
    proc.stdin.end(`${lines.join("\n")}\n`);
  });
  const heads = stdout.trim().split("\n").map((line) => JSON.parse(line)).map((r) => [r.id, r.result.content[0].text.split("\n")[0]]);
  assert.deepEqual(heads.map(([id]) => id), [0, 1, 2, 3, 4]);
  assert.deepEqual(heads.map(([, head]) => head.replace(/plan=hp_[0-9a-f]{16} /, "")), [
    "HAM-PLAN v1 tier=1 budget=1/3", "HAM-PLAN v1 tier=1 budget=2/3", "HAM-PLAN v1 tier=1 budget=3/3",
    "HAM-PLAN v1 tier=1 budget=3/3 error=ERR_HAM_BUDGET", "HAM-PLAN v1 tier=1 budget=3/3 error=ERR_HAM_BUDGET",
  ]);
  assert.equal(JSON.parse(readFileSync(join(pluginData, "ham", "plans", sessionId, "0.json"), "utf8")).attempts, 3);
});
