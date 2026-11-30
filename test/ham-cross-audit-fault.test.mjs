import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { main } from "../scripts/ham/cross-audit.mjs";
import { computeTurnReceipt, treeOid } from "../scripts/ham/receipt.mjs";
import { appendRun, planDir, recordOracleEnd } from "../scripts/ham/runs.mjs";
import { createTempDir } from "./fixtures.mjs";

function fixture(timeoutMs) {
  const home = realpathSync(createTempDir("hstack-cross-fault-"));
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const cwd = join(home, "repo"), dataDir = join(home, "data"), bin = join(home, "bin");
  for (const dir of [cwd, dataDir, bin]) mkdirSync(dir);
  symlinkSync("/usr/bin/tar", join(bin, "tar"));
  execFileSync("git", ["init", "-q", cwd]);
  writeFileSync(join(cwd, "seed.txt"), "original");
  const conversationKey = "fault", planId = "plan-fault", turn = 0;
  const plan = { planId, conversationKey, tier: 2, turnStartStepIndex: turn, root: cwd, head: null,
    baseTree: treeOid(cwd), oracles: [], quark: { units: [] } };
  const plans = planDir(dataDir, conversationKey); mkdirSync(plans, { recursive: true });
  writeFileSync(join(plans, "0.json"), JSON.stringify(plan));
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ crossAudit: "agy", crossAuditTimeoutMs: timeoutMs }));
  appendRun(dataDir, conversationKey, { kind: "oracle_start", planId, oracleKeys: ["hstack:cross-audit"] });
  const env = { HOME: home, TMPDIR: home, PATH: bin };
  let stderr = "";
  return { home, cwd, fake: body => writeFileSync(join(bin, "agy"), `#!${process.execPath}\nconst fs = require('node:fs');\n${body}\n`, { mode: 0o700 }),
    run: () => main([], { cwd, dataDir, env, stderr: { write: text => { stderr += text; } }, stdout: { write() {} } }),
    stderr: () => stderr, result: () => JSON.parse(readFileSync(join(dataDir, "ham", "audits", `${planId}.json`))),
    receipt: () => { assert.ok(recordOracleEnd(dataDir, conversationKey, { ok: false })); return computeTurnReceipt({ dataDir, conversationKey, turn }); } };
}

test("F15 mutation of original discards PASS without rollback and falls back to same host", async () => {
  const f = fixture(10000), target = join(f.cwd, "seed.txt");
  f.fake(`fs.writeFileSync(${JSON.stringify(target)}, 'unexpected change');\nconsole.log('[감사 판정: 통과]');`);
  const auditedTree = treeOid(f.cwd);
  assert.equal(await f.run(), 1); const result = f.result();
  assert.equal(result.tree, auditedTree); assert.notEqual(treeOid(f.cwd), auditedTree);
  assert.equal(result.status, "error"); assert.equal(result.code, "mutated"); assert.equal(result.error, "ERR_AUDIT_MUTATED");
  assert.match(f.stderr(), /ERR_AUDIT_MUTATED/); assert.equal(result.body, "");
  assert.equal(readFileSync(target, "utf8"), "unexpected change");
  assert.deepEqual(f.receipt().audit, { mode: "same-host", crossAttempt: "error:mutated" });
});

function signal(pid, sig) {
  try { process.kill(pid, sig); return true; } catch (e) { if (e.code === "ESRCH") return false; throw e; }
}

test("F18 timeout kills the process group including the grandchild holding stdout", async () => {
  const limit = 1500, f = fixture(limit), pidfile = join(f.home, "pids.json");
  // Leader exits before timeout; inherited stdout alone keeps the audit pipe open.
  f.fake(`const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)', 'hstack-cross-fault-grandchild'], { stdio: ['ignore', 'inherit', 'inherit'] });
fs.writeFileSync(${JSON.stringify(pidfile)}, JSON.stringify([process.pid, child.pid])); child.unref();`);
  const pids = () => existsSync(pidfile) ? JSON.parse(readFileSync(pidfile)) : [];
  function cleanup() {
    const [leader, grandchild] = pids();
    if (leader) signal(-leader, "SIGKILL");
    if (grandchild) signal(grandchild, "SIGKILL");
  }
  // Independent deadline unblocks the test if production fails to close the inherited pipe.
  const watchdog = setTimeout(cleanup, limit + 5000);
  try {
    const before = performance.now(); const code = await f.run(); const elapsed = performance.now() - before;
    assert.equal(code, 1); assert.equal(f.result().status, "error"); assert.equal(f.result().code, "timeout");
    assert.ok(elapsed >= limit && elapsed < limit + 3500, `timeout ${limit}ms, returned after ${elapsed}ms`);
    const [leader, grandchild] = pids(); assert.ok(leader > 1 && grandchild > 1);
    for (let i = 0; i < 100 && signal(grandchild, 0); i++) await delay(20);
    assert.equal(signal(grandchild, 0), false, "grandchild PID still exists");
    assert.equal(signal(-leader, 0), false, "audit process group still exists");
    assert.deepEqual(f.receipt().audit, { mode: "same-host", crossAttempt: "error:timeout" });
  } finally { clearTimeout(watchdog); cleanup(); }
});
