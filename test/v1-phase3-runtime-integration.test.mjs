// hstack v1.0 Phase 3 Fast Runtime & Unit Integration Test Suite (FAST tier < 2s):
// - DR-01: Unprivileged OverlayFS CoW Sandbox + Kernel Landlock Self-Restriction + Safe Delta Apply + measureGate isolation
// - DR-03: Bayesian Noisy Group Testing in bisect.mjs, Speculative Partial-Order Planner,
//          Lexicographic Vector Lyapunov Converge, and pure co-design-merge Graph Patch invariants.
// Heavy multi-worktree Git E2E flows live in test/v1-phase3-e2e.test.mjs (full tier).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { closure, decide, decideBayesian } from "../scripts/graph/bisect.mjs";
import { applyPatch } from "../scripts/graph/patch.mjs";
import { measureGate } from "../scripts/graph/verify-gate.mjs";
import { attachVectorTelemetry, decideRound } from "../scripts/ham/converge.mjs";
import { planPartialOrderWaves } from "../scripts/v1/bayesian-integrator.mjs";
import {
  applyOverlayDelta,
  probeIsolationCapabilities,
  runInCowSandbox,
  runInCowSandboxAsync,
} from "../scripts/v1/cow-sandbox.mjs";
import { buildImportGraph, extractSemanticScope } from "../scripts/v1/semantic-scope.mjs";

const subjectDigest = createHash("sha256").update("phase3-subject").digest("hex");
const casHash = "a".repeat(64);
const casUri = `cas://sha256/${casHash}`;

describe("DR-01 CoW Sandbox + Kernel Landlock Runtime", () => {
  it("probes kernel isolation capabilities and enforces Landlock EACCES against lowerDir writes", async (t) => {
    const caps = probeIsolationCapabilities({ forceRefresh: true });
    assert.equal(typeof caps.recommendedEngine, "string");
    assert.equal(typeof caps.overlayfs, "boolean");
    assert.equal(typeof caps.landlock, "boolean");

    const dir = await mkdtemp(join(tmpdir(), "hstack-p3-cow-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "victim.txt"), "immutable-lower\n");
    await writeFile(join(dir, "remove-me.txt"), "old\n");

    if (!caps.overlayfs) {
      const fb = runInCowSandbox({
        lowerDir: dir,
        allowFallback: true,
        landlock: "off",
        argv: [process.execPath, "-e", 'require("node:fs").writeFileSync("created.txt", "ok\\n")'],
      });
      assert.equal(fb.mode, "copy-fallback");
      assert.equal(fb.exitCode, 0);
      assert.equal(fb.delta.changedCount, 1);
      return;
    }

    const res = runInCowSandbox({
      lowerDir: dir,
      landlock: caps.landlock ? "require" : "off",
      keepUpper: true,
      argv: [
        process.execPath,
        "-e",
        `
          const fs = require("node:fs");
          fs.writeFileSync("created.txt", "new\\n");
          fs.writeFileSync("victim.txt", "overlay-shadow\\n");
          fs.unlinkSync("remove-me.txt");
          let escapeErr = "NONE";
          try {
            fs.writeFileSync(${JSON.stringify(join(dir, "victim.txt"))}, "breach\\n");
          } catch (e) {
            escapeErr = e.code || e.message;
          }
          console.log(JSON.stringify({ escapeErr }));
        `,
      ],
    });
    t.after(() => res.sandboxDir && rm(res.sandboxDir, { recursive: true, force: true }));

    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.timedOut, false);
    assert.equal(await readFile(join(dir, "victim.txt"), "utf8"), "immutable-lower\n", "lowerDir must remain 100% untouched");
    assert.equal(await readFile(join(dir, "remove-me.txt"), "utf8"), "old\n", "lowerDir deleted file must remain intact");
    assert.deepEqual(res.delta.deleted, ["remove-me.txt"]);
    assert.deepEqual(res.delta.modified.map((m) => m.path).sort(), ["created.txt", "victim.txt"]);
    assert.equal(res.delta.changedCount, 3);

    if (caps.landlock) {
      assert.equal(res.mode, "overlayfs-landlock");
      assert.equal(res.landlockEnforced, true);
      assert.ok(res.landlockAbi >= 1);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.escapeErr, "EACCES", "Landlock must block absolute writes into lowerDir with EACCES");
    }

    const target = await mkdtemp(join(tmpdir(), "hstack-p3-apply-"));
    t.after(() => rm(target, { recursive: true, force: true }));
    await writeFile(join(target, "victim.txt"), "immutable-lower\n");
    await writeFile(join(target, "remove-me.txt"), "old\n");

    assert.throws(
      () => applyOverlayDelta(res.upperDir, target, { allowPaths: ["created.txt"] }),
      { code: "ERR_SCOPE_VIOLATION" },
    );
    assert.equal(await readFile(join(target, "remove-me.txt"), "utf8"), "old\n");

    const applied = applyOverlayDelta(res.upperDir, target, { allowPaths: ["created.txt", "victim.txt", "remove-me.txt"] });
    assert.deepEqual(applied.written.sort(), ["created.txt", "victim.txt"]);
    assert.deepEqual(applied.deleted, ["remove-me.txt"]);
    assert.equal(await readFile(join(target, "created.txt"), "utf8"), "new\n");
    assert.equal(await readFile(join(target, "victim.txt"), "utf8"), "overlay-shadow\n");
  });

  it("blocks forbidden .git path segments and target symlink ancestor escapes in applyOverlayDelta", async (t) => {
    const upper = await mkdtemp(join(tmpdir(), "hstack-p3-upper-"));
    const target = await mkdtemp(join(tmpdir(), "hstack-p3-target-"));
    const outside = await mkdtemp(join(tmpdir(), "hstack-p3-outside-"));
    t.after(() =>
      Promise.all([
        rm(upper, { recursive: true, force: true }),
        rm(target, { recursive: true, force: true }),
        rm(outside, { recursive: true, force: true }),
      ]),
    );
    await mkdir(join(upper, ".git"), { recursive: true });
    await writeFile(join(upper, ".git", "config"), "[core]\n");
    assert.throws(() => applyOverlayDelta(upper, target), { code: "ERR_UNSAFE_DELTA_PATH" });

    // Symlinked ancestor directory inside target must block both writes and deletions escaping workspace.
    const upper2 = await mkdtemp(join(tmpdir(), "hstack-p3-upper2-"));
    t.after(() => rm(upper2, { recursive: true, force: true }));
    await writeFile(join(outside, "victim.txt"), "safe-outside\n");
    await symlink(outside, join(target, "sub"));
    await mkdir(join(upper2, "sub"), { recursive: true });
    await writeFile(join(upper2, "sub", "victim.txt"), "overwrite\n");
    assert.throws(() => applyOverlayDelta(upper2, target), { code: "ERR_UNSAFE_DELTA_PATH" });
    assert.equal(await readFile(join(outside, "victim.txt"), "utf8"), "safe-outside\n");

    // Landlock must also ignore extraRwPaths="/", ancestor, descendant (including ".."-prefixed names), and symlink pointing at lowerDir.
    const caps = probeIsolationCapabilities();
    if (caps.overlayfs && caps.landlock) {
      const linkToOutside = join(target, "lower-link");
      const dotDotFile = join(outside, "..secret");
      await writeFile(dotDotFile, "dotdot-safe\n");
      await symlink(outside, linkToOutside);
      const r = runInCowSandbox({
        lowerDir: outside,
        landlock: "require",
        extraRwPaths: ["/", tmpdir(), linkToOutside, join(outside, "victim.txt"), dotDotFile],
        argv: [
          process.execPath,
          "-e",
          `const fs=require("node:fs"); const tryW = (p) => { try { fs.writeFileSync(p, "breach"); return "NONE"; } catch(e) { return e.code; } }; console.log(JSON.stringify({ v: tryW(${JSON.stringify(join(outside, "victim.txt"))}), d: tryW(${JSON.stringify(dotDotFile)}) }));`,
        ],
      });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout.trim()), { v: "EACCES", d: "EACCES" });
      assert.equal(await readFile(join(outside, "victim.txt"), "utf8"), "safe-outside\n");
      assert.equal(await readFile(dotDotFile, "utf8"), "dotdot-safe\n");
    }
  });

  it("executes measureGate inside cow-landlock isolation without mutating cwd", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "hstack-p3-gate-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "data.txt"), "orig\n");

    const measured = await measureGate({
      argv: [
        process.execPath,
        "-e",
        'const fs = require("node:fs"); fs.writeFileSync("side-effect.txt", "tmp"); console.log("ok");',
      ],
      cwd: dir,
      subjectDigest,
      isolation: "cow-landlock",
    });

    assert.equal(measured.exitCode, 0);
    assert.equal(measured.timedOut, false);
    assert.ok(measured.isolation);
    assert.equal(measured.isolation.changedCount, 1);
    assert.match(measured.isolation.merkleDigest, /^[0-9a-f]{64}$/);
    await assert.rejects(readFile(join(dir, "side-effect.txt"), "utf8"), { code: "ENOENT" });

    const asyncRes = await runInCowSandboxAsync({
      lowerDir: dir,
      allowFallback: true,
      landlock: "off",
      argv: [process.execPath, "-e", 'console.log("async-ok")'],
    });
    assert.equal(asyncRes.exitCode, 0);
    assert.equal(asyncRes.stdout.trim(), "async-ok");
  });
});

describe("DR-03 Bayesian Group Testing Integrator & Speculative Partial-Order Lattice", () => {
  it("resolves noisy non-monotone histories, keeps dependency closure, and enforces verified-green invariant for clean_flake", () => {
    const records = [
      { members: [0, 1], verdict: "red" },
      { members: [0, 1, 2], verdict: "green" },
      { members: [0, 1, 2, 3], verdict: "green" },
      { members: [0, 1], verdict: "green" },
    ];
    const rClean = decide({ size: 4, records, verdicts: {}, mode: "bayesian", alpha: 0.1, beta: 0.005 });
    assert.equal(rClean.outcome, "clean_flake");
    assert.equal(rClean.publish, 4);
    assert.deepEqual(rClean.blame, []);

    const rUnverified = decideBayesian({
      size: 3,
      records: [
        { members: [0], verdict: "green" },
        { members: [1], verdict: "green" },
        { members: [2], verdict: "green" },
        { members: [0, 1], verdict: "green" },
        { members: [1, 2], verdict: "green" },
        { members: [0, 2], verdict: "green" },
      ],
      alpha: 0.15,
      beta: 0.005,
      confidenceThreshold: 0.7,
    });
    assert.deepEqual(rUnverified.probe, [0, 1, 2], "must verify full batch green before clean_flake publish");

    // Safety invariant: if latest full-batch probe was red despite an earlier green, never publish clean_flake without re-verifying green.
    const rStaleGreen = decideBayesian({
      size: 2,
      records: [
        { members: [0, 1], verdict: "green" },
        { members: [0], verdict: "green" },
        { members: [1], verdict: "green" },
        { members: [0, 1], verdict: "green" },
        { members: [0, 1], verdict: "red" },
      ],
      alpha: 0.25,
      beta: 0.005,
      confidenceThreshold: 0.55,
    });
    assert.notEqual(rStaleGreen.outcome, "clean_flake", "stale green followed by latest red must not publish clean_flake");

    const deps = { 3: [1], 2: [0] };
    const hist = [];
    let res;
    for (let step = 0; step < 12; step += 1) {
      res = decide({ size: 4, deps, records: hist, verdicts: {}, mode: "bayesian", alpha: 0.08, beta: 0.005 });
      if (!res.probe) break;
      assert.deepEqual(closure(deps, res.probe), res.probe, "every Bayesian probe must be dependency-closed");
      hist.push({ members: res.probe, verdict: res.probe.includes(3) ? "red" : "green" });
    }
    assert.equal(res.outcome, "interaction");
    assert.deepEqual(res.blame, [1, 3]);
  });

  it("plans speculative partial-order waves using both path and semantic orthogonality", () => {
    const sA = extractSemanticScope("src/a.mjs", "export function alpha() { return 1; }\n");
    const sB = extractSemanticScope("src/b.mjs", 'import { alpha } from "./a.mjs";\nexport function beta() { return alpha() + 1; }\n');
    const sC = extractSemanticScope("src/c.mjs", "export function gamma() { return 3; }\n");
    const sD = extractSemanticScope("src/d.mjs", "export function delta() { return 4; }\n");
    const scopes = [sA, sB, sC, sD];
    const graph = buildImportGraph(scopes);

    const plan = planPartialOrderWaves(
      [
        { id: "nA", writeScope: ["src/a.mjs"], readScope: [], dependsOn: [], gateKey: "g1" },
        { id: "nB", writeScope: ["src/b.mjs"], readScope: [], dependsOn: [], gateKey: "g1" },
        { id: "nC", writeScope: ["src/c.mjs"], readScope: [], dependsOn: [], gateKey: "g1" },
        { id: "nD", writeScope: ["src/d.mjs"], readScope: [], dependsOn: [], gateKey: "g2" },
      ],
      { scopesByFile: scopes, importGraph: graph },
    );

    assert.equal(plan.totalWaves, 2);
    assert.deepEqual(plan.waves[0].lanes.flatMap((l) => l.nodeIds).sort(), ["nA", "nC", "nD"]);
    assert.deepEqual(plan.waves[1].lanes.flatMap((l) => l.nodeIds).sort(), ["nB"]);
    assert.equal(plan.waves[0].lanes.length, 2);
    assert.ok(plan.theoreticalGateReductionPct > 0);
  });
});

describe("DR-03 Vector Lyapunov Converge & co-design-merge Graph Patch", () => {
  it("supports lexicographic vector progress, limit-cycle detection, and co_design_merge routing in decideRound", () => {
    const r1 = {
      runStatus: "held",
      v: 2,
      failingAssertions: 10,
      conflictEdges: 0,
      errorClasses: 2,
      repairable: [{ logicalId: "a", heldReason: "ERR_GATE_FAILED", exitCode: 1, signal: null, timedOut: false, conflictPaths: [] }],
      terminal: [],
    };
    const r2 = {
      runStatus: "held",
      v: 2,
      failingAssertions: 3,
      conflictEdges: 0,
      errorClasses: 1,
      repairable: [{ logicalId: "a", heldReason: "ERR_GATE_FAILED", exitCode: 2, signal: null, timedOut: false, conflictPaths: [] }],
      terminal: [],
    };
    assert.deepEqual(decideRound([r1, r2]), { decision: "repair", units: ["a"] });

    const c0 = { ...r1, astDiffDigest: "d-1", errorSignatures: ["E_TYPE"] };
    const c1 = { ...r2, astDiffDigest: "d-2", errorSignatures: ["E_RANGE"] };
    const c2 = { ...r1, v: 1, failingAssertions: 1, astDiffDigest: "d-1", errorSignatures: ["E_TYPE"] };
    assert.deepEqual(decideRound([c0, c1, c2]), { decision: "stop", reason: "limit_cycle", matchedRound: 0 });

    const mRound = attachVectorTelemetry(
      { runStatus: "held", v: 2, repairable: r1.repairable, terminal: [] },
      { receipts: [{ reason: "ERR_BATCH_INTERACTION", failureSet: ["a", "b"] }], state: { nodes: {} } },
    );
    assert.deepEqual(decideRound([mRound]), {
      decision: "co_design_merge",
      reason: "interaction_rewrite",
      pairs: [["a", "b"]],
    });
  });

  it("enforces co-design-merge termination (|V_live|-1), scope union, rewiring, gate compatibility, and depth limits", async () => {
    const baseNode = (id, extra = {}) => ({
      schemaVersion: 1,
      id,
      logicalId: id,
      kind: "write",
      status: "held_conflict",
      required: true,
      dependsOn: [],
      writeScope: [`${id}.js`],
      readScope: [],
      estimatedMinutes: 5,
      priority: 0,
      prompt: `Write ${id}`,
      skills: [],
      rules: [],
      gateArgv: ["node", "-e", "0"],
      highestIssuedEpoch: 1,
      infraRetries: 0,
      topoRank: 0,
      topologicalRank: 0,
      attempt: null,
      receiptUri: casUri,
      execKey: null,
      gateKey: null,
      ...extra,
    });
    const state = {
      schemaVersion: 2,
      runId: "r-unit",
      graphRev: 1,
      limits: {
        maxNodes: 256, maxWidth: 64, maxDepth: 64, readConcurrency: 6,
        minParallelFraction: 0.65, maxEdgeDensity: 1.2, minEstimatedMinutes: 15, minIndependent: 3,
        maxInfraRetries: 3, maxFlakyDiagnostics: 1, maxInlineBytesPerNode: 4500, maxInlineBytesPerWave: 15000,
      },
      joinMembers: {},
      logicalOutputMap: { a: "a", b: "b", c: "c", d: "d" },
      nodes: {
        a: baseNode("a"),
        b: baseNode("b", { flaky: true, volatility: { dynamicReads: [{ name: "clock" }] } }),
        c: baseNode("c", { status: "pending", dependsOn: ["a", "b"], receiptUri: null }),
        d: baseNode("d", { gateArgv: ["node", "-e", "1"] }),
      },
    };
    const io = { get: async () => "{}" };

    // Distinct gate commands must be rejected.
    await assert.rejects(
      applyPatch(state, "co-design-merge", { node: "a", expectedRev: 1, opId: "m-bad", patch: { partner: "d" } }, io),
      { code: "ERR_GRAPH_PATCH" },
    );

    // Valid merge strictly reduces live node count 4 -> 3 and rewires c & logicalOutputMap.
    const merged = await applyPatch(
      state,
      "co-design-merge",
      { node: "a", expectedRev: 1, opId: "m-1", patch: { partner: "b", prompt: "Resolve interaction" } },
      io,
    );
    const id = merged.response.nodeId;
    assert.equal(id, "a::merge::b::d1");
    const live = Object.values(merged.state.nodes).filter((n) => n.status !== "superseded_by_repair");
    assert.equal(live.length, 3);
    assert.deepEqual(merged.state.nodes[id].writeScope, ["a.js", "b.js"]);
    assert.deepEqual(merged.state.nodes[id].mergedLogicalIds, ["a", "b"]);
    assert.equal(merged.state.nodes[id].flaky, true, "partner flaky flag must be preserved across co-design-merge");
    assert.deepEqual(merged.state.nodes[id].volatility, { dynamicReads: [{ name: "clock" }] });
    assert.deepEqual(merged.state.nodes.c.dependsOn, [id]);
    assert.equal(merged.state.logicalOutputMap.a, id);
    assert.equal(merged.state.logicalOutputMap.b, id);

    // Depth limit > 2 must be rejected.
    const deepState = structuredClone(merged.state);
    deepState.nodes[id].status = "held_conflict";
    deepState.nodes[id].receiptUri = casUri;
    deepState.nodes[id].mergeDepth = 2;
    deepState.nodes.d.gateArgv = ["node", "-e", "0"];
    await assert.rejects(
      applyPatch(deepState, "co-design-merge", { node: id, expectedRev: deepState.graphRev, opId: "m-deep", patch: { partner: "d" } }, io),
      { code: "ERR_MERGE_DEPTH" },
    );
  });
});
