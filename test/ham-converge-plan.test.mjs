import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { resolveGraphPaths } from "../scripts/graph/cli.mjs";
import { dispatch } from "../scripts/graph/state-machine.mjs";
import { transaction } from "../scripts/graph/wal-store.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";

// The graph CLI and MCP server resolve the same private host store for this workspace.
export async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "ham-converge-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "repo"), dataDir = join(dir, "data");
  await mkdir(workspace);
  await mkdir(dataDir);
  for (const [key, value] of Object.entries({ HSTACK_HOST: "antigravity", PLUGIN_DATA: dataDir })) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: workspace })).stdout.trim();
  await git("init", "-qb", "main");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@invalid");
  await git("commit", "--allow-empty", "-qm", "base");
  const conversationId = randomUUID(), transcriptPath = join(dir, `${conversationId}.jsonl`);
  await writeFile(transcriptPath, JSON.stringify({ type: "user", sessionId: conversationId, message: { role: "user", content: "ham으로 고쳐" } }) + "\n");
  const session = { conversationId, transcriptPath, cwd: workspace };
  const { root } = await resolveGraphPaths({ workspace }, { cwd: workspace, env: process.env });
  await mkdir(root, { recursive: true, mode: 0o700 });
  const handle = createMcpServerHandler({ dataDir, register: "neutral" });
  const call = async (name, args) => (await handle({ id: 1, method: "tools/call",
    params: { name, arguments: { ...args, _session: session } } })).result.content[0].text;
  const plan = units => call("ham_plan", { action: "plan", quark: { goal: "독립된 단위들을 고친다", units } });
  const stored = async () => JSON.parse(await readFile(join(dataDir, "ham", "plans", conversationId, "0.json"), "utf8"));
  const converge = (run_id, extra = {}) => call("ham_plan", { action: "converge", run_id, ...extra });
  const verify = () => call("verify_completion", { modified_files: [], inspected_files: [], verification_runs: [],
    unverified_scope: [], self_assessment: "그래프 결과를 확인했습니다." });
  const graph = (run, command, args) => dispatch(command, { root, workspace, run, ...args });
  return { plan, converge, stored, verify, handle, graph, root, workspace, git, dataDir, conversationId };
}

export const units = ["api", "cli", "core", "view"].map((id, i) => ({
  id, writeScope: [`${id}.js`], oracleScope: [`test/${id}.js`], estimatedMinutes: 10, expect: i ? "red" : "green",
  gateArgv: [process.execPath, "-e", `process.exit(require('fs').readFileSync('${id}.js', 'utf8') === 'good\\n' ? 0 : 7)`],
}));
export async function planned(f) {
  const text = await f.plan(units);
  assert.match(text, /^HAM-PLAN v1 tier=3 /);
  const record = await f.stored();
  assert.match(record.runId ?? "", /^[a-zA-Z0-9][\w.-]+$/);
  assert.ok(text.includes(`- runId: ${record.runId}\n`));
  return record;
}
export async function compile(f, record) {
  await f.graph(record.runId, "compile", { opId: "compile", spec: JSON.parse(await readFile(record.graphSpecPath, "utf8")) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  test("converge accepts only the run named by this turn's Tier 3 plan", async t => {
    const f = await fixture(t);
    const schema = f.handle({ id: 1, method: "tools/list" }).result.tools.find(tool => tool.name === "ham_plan").inputSchema;
    assert.ok(schema.properties.action.enum.includes("converge"));
    assert.equal(schema.properties.run_id.type, "string");
    assert.equal(schema.additionalProperties, false);
    assert.match(await f.converge("other"), /^HAM-PLAN v1 error=ERR_HAM_NO_TIER3_PLAN\n/);
    const record = await planned(f);
    assert.match(await f.converge("other"), /^HAM-PLAN v1 error=ERR_HAM_RUN_ID\n/);
    assert.match(await f.converge(record.runId, { failures: [] }), /^HAM-PLAN v1 error=ERR_HAM_ARGS\n/);
    assert.match(await f.converge(record.runId), /^HAM-PLAN v1 error=ERR_HAM_RUN_STATE\n/);
    assert.deepEqual((await f.stored()).rounds, []);
    assert.match(await f.verify(), /^HSTACK-RECEIPT v1 RECEIPT_ERROR -\n\[검증 반려\]/);
    const spec = JSON.parse(await readFile(record.graphSpecPath, "utf8"));
    spec.nodes[0].gateArgv = ["true"];
    await f.graph(record.runId, "compile", { opId: "wrong-spec", spec });
    assert.match(await f.converge(record.runId), /^HAM-PLAN v1 error=ERR_HAM_RUN_STATE\n/);
    assert.match(await f.verify(), /^HSTACK-RECEIPT v1 RECEIPT_ERROR -\n\[검증 반려\]/);
  });

  const update = (f, runId, opId, fn) => transaction(f.root, runId, { type: "FixturePrepared", opId, payload: {} }, state => {
    fn(state);
    return { state, response: {} };
  });
  test("rounds accumulate from the WAL, including a stop ref; a replan cannot renew the turn budget", async t => {
    const f = await fixture(t), record = await planned(f);
    await compile(f, record);
    await update(f, record.runId, "fail", state => { state.status = "held"; state.nodes.api.status = "failed_logic"; });
    const prefix = `HAM-PLAN v1 tier=3 plan=${record.planId} decision=`;
    assert.equal(await f.converge(record.runId), `${prefix}repair round=0 V=4 units=api`);
    assert.equal(await f.converge(record.runId), `${prefix}stop round=1 V=4 reason=not_decreasing\n- 보존 참조: refs/hstack/runs/${record.runId}/accepted`);
    const next = await planned(f);
    assert.equal(next.runId, `${record.runId}-p2`);
    assert.match(await f.converge(record.runId), /error=ERR_HAM_RUN_ID/);
    await compile(f, next);
    await update(f, next.runId, "done", state => { state.status = "completed"; for (const n of Object.values(state.nodes)) n.status = "accepted"; });
    const results = await Promise.all(Array.from({ length: 4 }, () => f.converge(next.runId)));
    assert.deepEqual(results.map(text => text.split("\n")[0]).sort(), [
      "HAM-PLAN v1 error=ERR_HAM_BUDGET", "HAM-PLAN v1 error=ERR_HAM_BUDGET", `${prefix}land round=0 V=0`, `${prefix}land round=1 V=0`,
    ].sort());
    assert.deepEqual((await f.stored()).rounds.map(r => [r.runId, r.v]), [[record.runId, 4], [record.runId, 4], [next.runId, 0], [next.runId, 0]]);
  });

  test("Tier 3 verifies the current Run without converge: row 1/landed precede scope drift, and a landed tip passes", async t => {
    const f = await fixture(t), { runId, graphSpecPath } = await planned(f);
    await compile(f, { runId, graphSpecPath });
    const stray = join(f.workspace, "undeclared.js");
    await writeFile(stray, "// outside plan\n");
    const check = async verdict => {
      const result = await f.verify();
      assert.match(result, new RegExp(`^HSTACK-RECEIPT v1 ${verdict} [0-9a-f]{64}\\n\\[${verdict === "PASS" ? "완료 검증 통과" : "검증 반려"}\\]`));
      const digest = result.split("\n")[0].split(" ").at(-1);
      return JSON.parse(await readFile(join(f.dataDir, "receipts", f.conversationId, `${digest}.json`), "utf8"));
    };
    await update(f, runId, "partial", state => { state.acceptedTip = state.startBase; });
    await check("RUN_INCOMPLETE");
    await update(f, runId, "no-tip", state => { state.status = "completed"; state.acceptedTip = null; });
    await check("RUN_INCOMPLETE");
    await update(f, runId, "done", state => { state.acceptedTip = state.startBase; for (const n of Object.values(state.nodes)) n.status = "accepted"; });
    await check("NOT_LANDED");
    const head = await f.git("rev-parse", "HEAD");
    await transaction(f.root, runId, { type: "Landed", opId: "land-fixture", payload: {} }, state => ({
      state,
      response: { mode: "branch", oldHead: head, newHead: head, verifiedTree: head, verified: true, targetRef: `refs/heads/hstack/${runId}` },
    }));
    await check("SCOPE_DRIFT");
    await rm(stray);
    await writeFile(join(f.workspace, "api.js"), "good\n");
    const receipt = await check("PASS");
    assert.deepEqual(receipt.oracles, []);
    assert.deepEqual(receipt.run, { id: runId, status: "completed", accepted: head, landed: head, mode: "branch", units: { accepted: 4 }, rounds: 0 });
  });

  test("a previously pinned turn cannot switch to a Tier 3 run receipt", async t => {
    const f = await fixture(t);
    assert.match(await f.plan([units[0]]), /tier=1 /);
    assert.match(await f.plan(units), /tier=2 /);
    const plan = await f.stored();
    assert.equal(plan.receiptLocked, true);
    assert.equal(plan.runId, undefined);
    assert.match(await f.converge("other"), /error=ERR_HAM_NO_TIER3_PLAN/);
    assert.match(await f.verify(), /^HSTACK-RECEIPT v1 NOT_PINNED /);
  });
}
