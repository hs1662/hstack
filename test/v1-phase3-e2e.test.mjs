// hstack v1.0 Phase 3 Full Multi-Worktree E2E Test Suite (full tier):
// Exercises real Git worktrees, Bayesian noisy integrator with CoW isolation, and
// full Tier-3 interaction -> ham_plan converge (co_design_merge) -> co-design-merge patch -> integrate -> land.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { factDigest } from "../scripts/graph/reducer.mjs";
import { batchFixture } from "./graph-batch-fixture.mjs";
import { fixture as hamFixture } from "./ham-converge-plan.test.mjs";

const exec = promisify(execFile);

describe("Phase 3 Real-Git E2E: Bayesian Integrator + CoW Isolation + co-design-merge Landing", () => {
  it("recovers a clean_flake batch end-to-end inside real Git integrator with bayesian + cowIsolation policy", async (t) => {
    const f = await batchFixture(t, {
      count: 2,
      policy: { B0: 2, Bmax: 2, mode: "bayesian", noiseAlpha: 0.15, noiseBeta: 0.005, confidenceThreshold: 0.85, cowIsolation: "cow" },
    });
    for (const id of f.ids) await f.seal(id);

    await f.setTable({ "A,B": 1 });
    const first = await f.integrate("top-flake");
    assert.equal(first.status, "bisecting");

    await f.setTable({});
    let resp;
    for (let i = 0; i < 6; i += 1) {
      resp = await f.integrate(`probe-${i}`);
      if (resp.status !== "bisecting") break;
    }
    assert.equal(resp.status, "accepted");
    const s = await f.status();
    for (const id of f.ids) assert.equal(s.nodes[id].status, "accepted");
  });

  it("runs full Tier-3 interaction -> ham_plan converge (co_design_merge) -> co-design-merge patch -> integrate -> land", async (t) => {
    const f = await hamFixture(t);
    const gateCode = `
      const fs = require("node:fs");
      const a = fs.existsSync("a.js") ? fs.readFileSync("a.js", "utf8").trim() : "";
      const b = fs.existsSync("b.js") ? fs.readFileSync("b.js", "utf8").trim() : "";
      if (a && b && a !== b) process.exit(9);
      process.exit(0);
    `;
    const sharedGate = [process.execPath, "-e", gateCode];
    const units = [
      { id: "a", writeScope: ["a.js"], oracleScope: ["test/a.js"], estimatedMinutes: 10, expect: "green", gateArgv: sharedGate },
      { id: "b", writeScope: ["b.js"], oracleScope: ["test/b.js"], estimatedMinutes: 10, expect: "red", gateArgv: sharedGate },
      { id: "c", writeScope: ["c.js"], oracleScope: ["test/c.js"], estimatedMinutes: 10, expect: "red", gateArgv: sharedGate, dependsOn: ["a", "b"] },
      { id: "d", writeScope: ["d.js"], oracleScope: ["test/d.js"], estimatedMinutes: 10, expect: "red", gateArgv: sharedGate },
    ];
    const planText = await f.plan(units);
    assert.match(planText, /^HAM-PLAN v1 tier=3 /);
    const record = await f.stored();
    const spec = JSON.parse(await readFile(record.graphSpecPath, "utf8"));
    spec.policy = { integration: { B0: 2, Bmax: 4, mode: "bayesian", noiseAlpha: 0.08, noiseBeta: 0.005 } };
    await f.graph(record.runId, "compile", { opId: "compile", spec });

    let step = 0;
    const graph = (cmd, args) => f.graph(record.runId, cmd, args);
    const writeUnit = async (node, files, expectedRev) => {
      const op = `op-${++step}`;
      const { instructionPath: token, worktreePath } = await graph("claim", { node, expectedRev, opId: `${op}-claim` });
      await graph("start", { token, hostHandle: op, opId: `${op}-start` });
      for (const [rel, body] of Object.entries(files)) {
        await writeFile(join(worktreePath, rel), body);
      }
      const firstPath = Object.keys(files)[0];
      const provenance = {
        evidenceSpans: [{ spanId: "s", path: firstPath, startLine: 1, endLine: 1 }],
        claims: [{ claimId: "c", text: node, spanIds: ["s"] }],
        edgeCases: [],
        failureEvidence: [],
      };
      provenance.factDigest = factDigest(provenance);
      const settled = await graph("settle", {
        token,
        opId: `${op}-settle`,
        outcome: "accepted",
        receipt: { workerReportedStatus: "completed", inlineSummary: node, provenance },
      });
      assert.equal(settled.status, "sealed");
    };

    await writeUnit("a", { "a.js": "v1\n" }, 1);
    await writeUnit("b", { "b.js": "v2\n" }, 1);

    let intRes;
    for (let i = 0; i < 10; i += 1) {
      intRes = await graph("integrate", { opId: `int-${++step}` });
      if (intRes.status !== "bisecting") break;
    }
    assert.equal(intRes.status, "held_conflict");
    const stBefore = await graph("status");
    const liveBefore = Object.values(stBefore.nodes).filter((n) => n.status !== "superseded_by_repair").length;
    assert.equal(liveBefore, 4);

    const convText = await f.converge(record.runId);
    assert.match(convText, /decision=co_design_merge\b/);
    assert.match(convText, /pairs=a\+b/);

    const merged = await graph("co-design-merge", {
      node: "a",
      expectedRev: stBefore.graphRev,
      opId: "merge-ab",
      patch: { partner: "b", prompt: "Align a.js and b.js to v2 together" },
    });
    assert.equal(merged.nodeId, "a::merge::b::d1");

    const stAfterMerge = await graph("status");
    const liveAfter = Object.values(stAfterMerge.nodes).filter((n) => n.status !== "superseded_by_repair").length;
    assert.equal(liveAfter, 3);
    assert.deepEqual(stAfterMerge.nodes[merged.nodeId].writeScope, ["a.js", "b.js"]);
    assert.deepEqual(stAfterMerge.nodes.c.dependsOn, [merged.nodeId]);
    assert.equal(stAfterMerge.logicalOutputMap.a, merged.nodeId);
    assert.equal(stAfterMerge.logicalOutputMap.b, merged.nodeId);

    await writeUnit(merged.nodeId, { "a.js": "v2\n", "b.js": "v2\n" }, stAfterMerge.graphRev);
    assert.equal((await graph("integrate", { opId: `int-${++step}` })).status, "accepted");

    await writeUnit("d", { "d.js": "ok\n" }, stAfterMerge.graphRev);
    await writeUnit("c", { "c.js": "ok\n" }, stAfterMerge.graphRev);
    while ((await graph("integrate", { opId: `int-${++step}` })).status !== "idle") {}

    const finalState = await graph("status");
    assert.equal(finalState.status, "completed");
    assert.match(await f.converge(record.runId), /decision=land\b/);

    const landed = await graph("land", { mode: "branch", branch: `hstack/${record.runId}`, opId: "land-final" });
    assert.equal(landed.newHead, await f.git("rev-parse", `refs/hstack/runs/${record.runId}/accepted`));
    assert.equal((await exec("git", ["show", `${landed.newHead}:a.js`], { cwd: f.workspace })).stdout.trim(), "v2");
    assert.equal((await exec("git", ["show", `${landed.newHead}:b.js`], { cwd: f.workspace })).stdout.trim(), "v2");
    assert.equal((await exec("git", ["show", `${landed.newHead}:c.js`], { cwd: f.workspace })).stdout.trim(), "ok");
  });
});
