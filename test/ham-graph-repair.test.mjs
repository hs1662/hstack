import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { factDigest } from "../scripts/graph/reducer.mjs";
import { compile, fixture, planned, units } from "./ham-converge-plan.test.mjs";

test("v2: a measured writer failure is repaired, integrated, and landed with a run receipt", async t => {
  const f = await fixture(t), plan = await planned(f), { runId } = plan;
  await compile(f, plan);
  const graph = (command, args) => f.graph(runId, command, args);
  let step = 0;
  const integrate = () => graph("integrate", { opId: `integrate-${++step}` });
  async function writeUnit(node, path, contents, expectedRev) {
    const op = `attempt-${++step}`;
    const { instructionPath: token, worktreePath } = await graph("claim", { node, expectedRev, opId: `${op}-claim` });
    await graph("start", { token, hostHandle: op, opId: `${op}-start` });
    await writeFile(join(worktreePath, path), contents);
    const provenance = { evidenceSpans: [{ spanId: "s", path, startLine: 1, endLine: 1 }],
      claims: [{ claimId: "c", text: path, spanIds: ["s"] }], edgeCases: [], failureEvidence: [] };
    provenance.factDigest = factDigest(provenance);
    const { status } = await graph("settle", { token, opId: `${op}-settle`, outcome: "accepted",
      receipt: { workerReportedStatus: "completed", inlineSummary: path, provenance } });
    assert.equal(status, "sealed");
  }
  for (const { id } of units) {
    await writeUnit(id, `${id}.js`, id === "api" ? "bad\n" : "good\n", 1);
    assert.equal((await integrate()).status, id === "api" ? "failed_logic" : "accepted");
  }
  assert.equal((await integrate()).status, "idle");
  assert.equal((await graph("status")).status, "held");
  assert.match(await f.verify(), /^HSTACK-RECEIPT v1 RUN_INCOMPLETE /);
  const decision = await f.converge(runId);
  assert.match(decision, /decision=repair round=0 V=1 units=api$/);
  const [failed] = (await f.stored()).rounds[0].repairable;
  assert.deepEqual([failed.logicalId, failed.exitCode, failed.signal, failed.timedOut], ["api", 7, null, false]);
  const state = await graph("status");
  const { nodeId } = await graph("inject-repair", { node: state.logicalOutputMap[failed.logicalId], expectedRev: state.graphRev, opId: "repair" });
  assert.equal(nodeId, "api::repair::e1");
  const ready = await graph("ready");
  assert.deepEqual(ready.ready.map(n => n.id), [nodeId]);
  await writeUnit(nodeId, "api.js", "good\n", ready.graphRev);
  assert.equal((await integrate()).status, "accepted");
  assert.equal((await integrate()).status, "idle");
  assert.match(await f.converge(runId), /decision=land round=1 V=0$/);
  const land = await graph("land", { mode: "branch", branch: `hstack/${runId}`, opId: "land" });
  assert.equal(land.newHead, await f.git("rev-parse", `refs/hstack/runs/${runId}/accepted`));
  const result = await f.verify();
  assert.match(result, /^HSTACK-RECEIPT v1 PASS [0-9a-f]{64}\n\[완료 검증 통과\]/);
  const digest = result.split("\n")[0].split(" ").at(-1);
  const receipt = JSON.parse(await readFile(join(f.dataDir, "receipts", f.conversationId, `${digest}.json`), "utf8"));
  assert.deepEqual(receipt.run, { id: runId, status: "completed", accepted: land.newHead, landed: land.newHead, mode: "branch", units: { accepted: 4 }, rounds: 2 });
});
