import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { resolveCrossAudit } from "../scripts/governance/config.mjs";
import { decideGate } from "../scripts/governance/decide-gate.mjs";
import { main } from "../scripts/ham/cross-audit.mjs";
import { computeTurnReceipt, treeOid } from "../scripts/ham/receipt.mjs";
import { appendRun, planDir, recordOracleEnd } from "../scripts/ham/runs.mjs";
import { createTempDir } from "./fixtures.mjs";

const home = realpathSync(createTempDir("hstack-cross-fast-"));
// Internal git helpers inherit the test worker environment rather than the injected CLI environment.
Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const pass = "[감사 판정: 통과]", reject = "[감사 판정: 반려]";
const read = path => JSON.parse(readFileSync(path, "utf8"));
async function fixture() {
  const dir = realpathSync(createTempDir("hstack-cross-fast-"));
  const cwd = join(dir, "repo"), dataDir = join(dir, "data"), bin = join(dir, "bin");
  for (const path of [cwd, dataDir, bin]) mkdirSync(path);
  // No fallback to PATH on the host, even when the selected binary is deliberately absent.
  symlinkSync("/usr/bin/tar", join(bin, "tar"));
  await promisify(execFile)("git", ["init", "-q", cwd]);
  writeFileSync(join(cwd, "seed.txt"), "working tree snapshot");
  const plan = { planId: "plan-fast", conversationKey: "session", turnStartStepIndex: 0, tier: 2,
    root: cwd, head: null, baseTree: treeOid(cwd), oracles: [], quark: { units: [] } };
  const plans = planDir(dataDir, plan.conversationKey);
  mkdirSync(plans, { recursive: true });
  writeFileSync(join(plans, "0.json"), JSON.stringify(plan));
  const config = value => writeFileSync(join(dataDir, "config.json"), JSON.stringify(value));
  const start = () => appendRun(dataDir, plan.conversationKey, { kind: "oracle_start", planId: plan.planId, oracleKeys: ["hstack:cross-audit"] });
  const end = ok => recordOracleEnd(dataDir, plan.conversationKey, { ok, tree: ok ? treeOid(cwd) : null });
  const recordWrite = paths => appendRun(dataDir, plan.conversationKey, { kind: "write", planId: plan.planId, paths });
  const receipt = () => computeTurnReceipt({ dataDir, conversationKey: plan.conversationKey, turn: 0 });
  const calls = join(dir, "launches"), result = join(dataDir, "ham", "audits", `${plan.planId}.json`);
  const fake = (name, body) => writeFileSync(join(bin, name), `#!${process.execPath}\nconst fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(calls)}, 'launch\\n');\n${body}\n`, { mode: 0o700 });
  const env = { HOME: home, PATH: bin, TMPDIR: dir, TERM: "dumb", LANG: "C", LC_ALL: "C", XDG_STATE_HOME: dir,
    ANTHROPIC_API_KEY: "fake-only", CLAUDE_PLUGIN_ROOT: dir, PLUGIN_DATA: dataDir, UNRELATED_VAR: "drop-me" };
  const sink = { write() {} };
  const run = (argv = []) => main(argv, { env, cwd, dataDir, stdout: sink, stderr: sink });
  return { dir, cwd, dataDir, config, start, end, recordWrite, receipt, calls, result, fake, env, run };
}

test("F14 child receives only allowed environment names at depth 1 and audits a copy", async () => {
  const f = await fixture(), observed = join(f.dir, "observed.json");
  f.config({ crossAudit: "agy" }); f.start();
  f.fake("agy", `fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ keys: Object.keys(process.env), depth: process.env.HSTACK_CROSS_AUDIT_DEPTH, cwd: process.cwd(), seed: fs.readFileSync('seed.txt', 'utf8') }));\nfs.writeFileSync('seed.txt', 'only the copy');\nconsole.log(JSON.stringify({ response: ${JSON.stringify(pass + "\n \n")} }));`);
  assert.equal(await f.run(), 0);
  const child = read(observed);
  assert.deepEqual(child.keys.filter(k => !/^(?:PATH|HOME|LANG|LC_.*|TERM|TMPDIR|XDG_.*|HSTACK_CROSS_AUDIT_DEPTH)$/.test(k)), []);
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_PLUGIN_ROOT"]) {
    assert.ok(f.env[name]); assert.ok(!child.keys.includes(name));
  }
  assert.equal(child.depth, "1"); assert.notEqual(child.cwd, f.cwd);
  assert.equal(child.seed, "working tree snapshot"); assert.equal(readFileSync(join(f.cwd, "seed.txt"), "utf8"), child.seed);
  const record = read(f.result);
  assert.equal(record.status, "pass"); assert.equal(record.planId, "plan-fast"); assert.equal(record.auditor, "agy");
  // Removing the result must not buy a second launch in the same turn.
  rmSync(f.result); assert.equal(await f.run(), 1); assert.equal(readFileSync(f.calls, "utf8"), "launch\n");
});

for (const [label, output, status, code] of [["reject", reject, "reject", null], ["tag followed by text", pass + "\nmore", "error", "no_verdict"]]) {
  test(`CLI returns 1 for ${label}`, async () => {
    const f = await fixture(); f.config({ crossAudit: "claude" }); f.start();
    f.fake("claude", `console.log(JSON.stringify({ result: ${JSON.stringify(output)} }));`);
    assert.equal(await f.run(), 1); const record = read(f.result);
    assert.equal(record.status, status); assert.equal(record.code, code);
  });
}

test("missing executable records no_binary; UTF-8 body is bounded to 64 KiB", async () => {
  for (const available of [false, true]) {
    const f = await fixture(); f.config({ crossAudit: "claude" }); f.start();
    if (available) f.fake("claude", `console.log('한'.repeat(30000) + '\\n' + ${JSON.stringify(pass)});`);
    assert.equal(await f.run(), available ? 0 : 1); const record = read(f.result);
    if (!available) { assert.equal(record.status, "error"); assert.equal(record.code, "no_binary"); continue; }
    assert.equal(record.bodyTruncated, true); assert.equal(record.body, "한".repeat(Math.floor(65536 / 3)));
    assert.ok(Buffer.byteLength(record.body) <= 65536);
  }
});

test("recursion, arguments, default and explicit off never launch or publish", async () => {
  const f = await fixture(); f.start(); f.fake("claude", `console.log(${JSON.stringify(pass)});`); f.fake("agy", `console.log(${JSON.stringify(pass)});`);
  async function skipped(argv) {
    assert.equal(await f.run(argv), 1); assert.ok(!existsSync(f.calls)); assert.ok(!existsSync(f.result));
  }
  await skipped(); f.config({ crossAudit: "off" }); await skipped();
  f.config({ crossAudit: "claude" }); await skipped(["extra"]);
  for (const depth of ["1", "2"]) { f.env.HSTACK_CROSS_AUDIT_DEPTH = depth; await skipped(); }
  delete f.env.HSTACK_CROSS_AUDIT_DEPTH;
  assert.equal(await f.run(), 0, "skipped calls did not spend the turn's attempt");
});

test("resolveCrossAudit is off by default and caps configured timeouts", async () => {
  const f = await fixture(); assert.deepEqual(resolveCrossAudit(f.dataDir), { mode: "off", timeoutMs: 180000 });
  f.config({ crossAudit: "unknown" }); assert.equal(resolveCrossAudit(f.dataDir).mode, "off");
  f.config({ crossAudit: "auto", crossAuditTimeoutMs: 600001 });
  assert.deepEqual(resolveCrossAudit(f.dataDir), { mode: "auto", timeoutMs: 600000 });
});

function publish(f, fields = {}) {
  mkdirSync(join(f.dataDir, "ham", "audits"), { recursive: true });
  writeFileSync(f.result, JSON.stringify({ planId: "plan-fast", auditor: "agy", status: "pass", code: null, tree: treeOid(f.cwd), ...fields }));
}
function gate(f, audits = [], { receipt = f.receipt(), unverifiedScope = [] } = {}) {
  return decideGate({ modified_files: [], inspected_files: [], verification_runs: [], unverified_scope: unverifiedScope,
    self_assessment: "감사 증거를 확인했습니다." }, { receipt, auditEscalation: "auto", register: "neutral",
    risk: { tier: "TIER_1", reasons: ["numstat_unavailable"] }, gitLedger: { gitAvailable: true, gitRoot: f.cwd, gitDirtyFiles: new Set() },
    ledger: { sessionRole: "main", transcriptAvailable: true, turnStartStepIndex: 0, sessionReadFiles: new Set(), turnWrittenFiles: new Set(),
      turnCodeWrittenFiles: new Set(), lastCodeWriteStepIndex: -1, turnExecutions: [], turnGateAttempts: [], turnSubagentAudits: audits } });
}

test("gate accepts a paired PASS on the same tree only", async () => {
  const f = await fixture(); publish(f);
  for (const start of [false, true]) {
    if (start) f.start();
    assert.equal(f.receipt().audit, undefined); const decision = gate(f);
    assert.equal(decision.verdict, "ESCALATE_AUDIT_REQUIRED", JSON.stringify(decision));
  }
  assert.ok(f.end(true)); assert.deepEqual(f.receipt().audit, { mode: "cross", auditor: "agy", verdict: "PASS" });
  assert.equal(gate(f).verdict, "PASS");
});

for (const [label, status, ok, fields, expected] of [
  ["failed exit with PASS", "pass", false, {}, "no_verdict"],
  ["missing result tree", "pass", true, { tree: undefined }, "no_verdict"],
  ["successful exit with REJECT", "reject", true, {}, "no_verdict"],
  ["successful exit with error", "error", true, { code: "timeout" }, "no_verdict"],
  ["measured timeout", "error", false, { code: "timeout" }, "timeout"],
]) {
  test(`gate leaves ${label} to the same host`, async () => {
    const f = await fixture(); f.start(); publish(f, { status, ...fields }); assert.ok(f.end(ok));
    assert.deepEqual(gate(f).details.audit, { mode: "same-host", crossAttempt: `error:${expected}` });
    assert.equal(gate(f).verdict, "ESCALATE_AUDIT_REQUIRED"); assert.equal(gate(f, [{ stepIndex: 2, verdict: "PASS" }]).verdict, "PASS");
  });
}

for (const [status, oldFile, oldEnd] of [["pass", true, true], ["pass", false, true], ["pass", true, false], ["reject", true, false]]) {
  test(`gate ignores stale ${status} (old file: ${oldFile}, old end: ${oldEnd})`, async () => {
    const f = await fixture(), seed = join(f.cwd, "seed.txt"), original = readFileSync(seed);
    f.start(); writeFileSync(seed, "previous tree");
    if (oldFile) publish(f, { status });
    if (oldEnd) assert.ok(f.end(true));
    writeFileSync(seed, original); // No write hook; the receipt's non-audit checks still pass.
    if (!oldFile) publish(f, { status });
    if (!oldEnd) assert.ok(f.end(status === "pass"));
    assert.deepEqual(gate(f).details.audit, { mode: "cross", auditor: "agy", verdict: status.toUpperCase(), stale: true });
    assert.equal(gate(f).verdict, "ESCALATE_AUDIT_REQUIRED"); assert.equal(gate(f, [{ stepIndex: 2, verdict: "PASS" }]).verdict, "PASS");
  });
}

test("gate does not count a pre-write cross REJECT on the same final tree", async () => {
  const f = await fixture(), seed = join(f.cwd, "seed.txt"), original = readFileSync(seed);
  f.start(); publish(f, { status: "reject" }); assert.ok(f.end(false));
  writeFileSync(seed, "changed after audit");
  f.recordWrite(["seed.txt"]);
  writeFileSync(seed, original);
  f.recordWrite(["seed.txt"]);

  const receipt = f.receipt();
  assert.equal(receipt.tree, read(f.result).tree);
  assert.ok(receipt.auditStartLine < receipt.lastWriteLine);
  assert.deepEqual(receipt.audit, { mode: "cross", auditor: "agy", verdict: "REJECT" });

  const audits = [{ stepIndex: 3, verdict: "REJECT" }];
  const unverifiedScope = ["원격 운영 환경 연동은 미검증"];
  const { audit, ...withoutAudit } = receipt;
  const control = gate(f, audits, { receipt: withoutAudit, unverifiedScope });
  const actual = gate(f, audits, { receipt, unverifiedScope });
  assert.equal(control.verdict, "REJECT");
  assert.equal(actual.verdict, control.verdict);
  assert.equal(control.metrics.auditRejectCount, 1);
  assert.equal(actual.metrics.auditRejectCount, control.metrics.auditRejectCount);
});

test("gate counts a post-write cross REJECT as an independent rejection", async () => {
  const f = await fixture(), seed = join(f.cwd, "seed.txt"), original = readFileSync(seed);
  writeFileSync(seed, "changed before audit");
  f.recordWrite(["seed.txt"]);
  writeFileSync(seed, original);
  f.recordWrite(["seed.txt"]);
  f.start(); publish(f, { status: "reject" }); assert.ok(f.end(false));

  const receipt = f.receipt();
  assert.ok(receipt.auditStartLine > receipt.lastWriteLine);
  const unverifiedScope = ["원격 운영 환경 연동은 미검증"];
  const decision = gate(f, [], { receipt, unverifiedScope });
  assert.equal(decision.verdict, "REJECT");
  assert.equal(decision.auditVerdict, "REJECT");
  assert.equal(decision.metrics.auditRejectCount, 1);

  const withSameHost = gate(f, [{ stepIndex: 3, verdict: "REJECT" }], { receipt, unverifiedScope });
  assert.equal(withSameHost.verdict, "PASS_WITH_AUDIT_DEGRADATION");
  assert.equal(withSameHost.metrics.auditRejectCount, 2);
});
