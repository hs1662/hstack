import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../scripts/graph/cli.mjs";
import { getBlob } from "../scripts/graph/gc.mjs";
import { batchFixture, exec, ref } from "./graph-batch-fixture.mjs";

const wide = { count: 4, policy: { B0: 4, Bmax: 4 } };
const cand = "refs/hstack/cand/r/";
const blob = async (f, uri) => JSON.parse(await getBlob(f.root, uri));
const sealAll = async f => { for (const id of f.ids) await f.seal(id); };
const byNode = r => Object.fromEntries((r.nodes ?? [r]).map(n => [n.nodeId, n.status]));

// Call integrate until it stops asking for another probe.
async function drain(f, prefix) {
  const responses = [];
  do responses.push(await f.integrate(`${prefix}${responses.length}`)); while (responses.at(-1).status === "bisecting");
  return responses;
}

// A `git` first on PATH that logs every merge-tree call and can fail them from the n-th call on (a file holds n).
async function mergeShim(t, f) {
  const bin = join(f.dir, "bin"), log = join(f.dir, "merge-tree.log"), failAt = join(f.dir, "fail-at");
  const real = (await exec("sh", ["-c", "command -v git"])).stdout.trim();
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh
case " $* " in *" merge-tree "*)
  echo "$*" >> '${log}'
  if [ -f '${failAt}' ] && [ "$(wc -l < '${log}')" -ge "$(cat '${failAt}')" ]; then echo "fatal: injected" >&2; exit 128; fi;;
esac
exec '${real}' "$@"
`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  t.after(() => { process.env.PATH = saved; });
  return { calls: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length,
    failFrom: n => writeFile(failAt, String(n)) };
}

test("O-B-1: the chain commits exist in order, and prefix bisection neither merges nor adds refs", async t => {
  const f = await batchFixture(t, wide), merges = await mergeShim(t, f);
  await sealAll(f);
  await f.setTable({ A: 1, "A,B": 1, "A,B,C": 1, "A,B,C,D": 1 });
  const base = await f.git("rev-parse", "HEAD"), first = await f.integrate("top");
  assert.equal(first.status, "bisecting");
  const s = await f.status(), batch = s.candidates[first.candidateId];
  assert.deepEqual(batch.pinRefs, ["", ".2", ".3", ".4"].map(suffix => `${cand}g0.1${suffix}`));
  let previous = base;
  for (const [i, pin] of batch.pinRefs.entries()) {
    const commit = await f.git("rev-parse", pin), id = f.ids[i];
    assert.equal(await f.git("show", "-s", "--format=%P", commit), `${previous} ${s.nodes[id].attempt.sealedCommit}`);
    assert.equal(await f.git("show", "-s", "--format=%s", commit), `hstack integrate r/${pin.slice(cand.length)}`);
    previous = commit;
  }
  assert.equal(previous, batch.candidateCommit);
  const refs = () => f.git("for-each-ref", "--format=%(refname) %(objectname)", cand);
  const before = await refs(), mergesBefore = await merges.calls();
  assert.equal(mergesBefore, 4);
  const rest = await drain(f, "probe");
  assert.deepEqual(rest.map(r => r.status), ["bisecting", "bisecting", "failed_logic"]);
  assert.equal(await merges.calls(), mergesBefore, "prefix probes must not merge");
  assert.equal(await refs(), before);
  assert.deepEqual(byNode(rest.at(-1)), { A: "failed_logic", B: "sealed", C: "sealed", D: "sealed" });
});

test("O-B-2: one culprit among four is found by prefix probes, and the green prefix is published after one gate", async t => {
  const f = await batchFixture(t, wide);
  await sealAll(f);
  await f.setTable({ C: 1, "A,B,C": 1, "A,B,C,D": 1 });
  const first = await f.integrate("top");
  assert.equal(first.status, "bisecting");
  const rest = await drain(f, "probe"), done = rest.at(-1);
  assert.equal(done.status, "accepted");
  assert.deepEqual(byNode(done), { A: "accepted", B: "accepted", C: "failed_logic", D: "sealed" });
  const runs = await f.gateRuns(), sets = runs.map(r => r.present.join(""));
  assert.deepEqual(sets, ["ABCD", "", "AB", "ABC", "C"]);
  const published = await f.git("rev-parse", ref);
  assert.equal(runs.filter(r => r.head === published).length, 1, "the published prefix was gated exactly once");
  const s = await f.status(), failure = await blob(f, s.nodes.C.receiptUri);
  assert.deepEqual([s.nodes.C.heldReason, failure.reason], ["ERR_GATE_FAILED", "ERR_GATE_FAILED"]);
  assert.deepEqual(s.nodes.C.failedExecKeys, [s.nodes.C.execKey]);
  assert.equal(await f.git("show", "-s", "--format=%P", ref), (await f.git("rev-parse", `${ref}~1`)) + " " + s.nodes.B.attempt.sealedCommit);
  assert.equal((await f.integrate("later")).status, "accepted");
  assert.equal((await f.status()).nodes.D.status, "accepted");
  assert.deepEqual(await f.integrate("idle"), { status: "idle" });
});

test("O-B-3: each half green and both red is an interaction held for repair, and inject-repair accepts it", async t => {
  const f = await batchFixture(t, { count: 2, policy: { B0: 2, Bmax: 4 } });
  await sealAll(f);
  await f.setTable({ "A,B": 1 });
  const first = await f.integrate("top"), rest = await drain(f, "probe"), done = rest.at(-1);
  assert.deepEqual([done.status, byNode(done)], ["held_conflict", { A: "held_conflict", B: "held_conflict" }]);
  const s = await f.status(), receipt = await blob(f, s.nodes.A.receiptUri);
  assert.equal(s.nodes.B.receiptUri, s.nodes.A.receiptUri);
  assert.deepEqual([s.nodes.A.heldReason, receipt.reason, receipt.failureSet], ["ERR_BATCH_INTERACTION", "ERR_BATCH_INTERACTION", ["A", "B"]]);
  assert.equal(receipt.candidateCommit, s.candidates[first.candidateId].candidateCommit);
  assert.equal(receipt.unresolved, undefined);
  assert.deepEqual(Object.values(s.candidates).map(c => c.state).sort(), ["discarded", "discarded", "discarded", "red"]);
  assert.equal(s.acceptedTip, null);
  assert.deepEqual(Object.values(s.worktrees).filter(w => w.phase !== "released"), [], "interaction held_conflict must release all worker worktrees");
  const repaired = await f.call("inject-repair", { node: "A", expectedRev: s.graphRev, opId: "repair-a", patch: { prompt: "make A and B agree" } });
  assert.equal(repaired.nodeId, "A::repair::e1");
});

test("O-B-4: after a red batch the baseline is gated once at the old tip", async t => {
  const f = await batchFixture(t, { count: 2, policy: { B0: 2, Bmax: 4 } });
  await sealAll(f);
  await f.setTable({ "A,B": 1 });
  const base = await f.git("rev-parse", "HEAD");
  await f.integrate("top");
  await drain(f, "probe");
  const atTip = (await f.gateRuns()).filter(r => r.head === base);
  assert.deepEqual(atTip.map(r => r.present), [[]]);
});

test("O-B-4: a red baseline blames nobody and sends every member back to sealed", async t => {
  const f = await batchFixture(t, { count: 2, policy: { B0: 2, Bmax: 4 } });
  await sealAll(f);
  await f.setTable({ "A,B": 1, "": 1 });
  await f.integrate("top");
  const [baseline] = await drain(f, "probe");
  assert.deepEqual([baseline.status, baseline.diagnostic, byNode(baseline)], ["sealed", "baseline_red", { A: "sealed", B: "sealed" }]);
  const s = await f.status();
  for (const id of f.ids) assert.deepEqual([s.nodes[id].status, s.nodes[id].attempt.candidateId], ["sealed", undefined]);
  await f.setTable({});
  assert.equal((await f.integrate("again")).status, "accepted");
});

const aimd = async f => { const s = await f.status(); return [s.currentBatchSize ?? 1, s.consecutiveGreen ?? 0]; };

// Seven seals and six integrates are too slow for the 30 s file limit of the fast tier. The fast tier keeps the pure AIMD step test.
test("O-B-5: K=5 green candidates double B, and a red candidate resets it to 1", async t => {
  const f = await batchFixture(t, { count: 7, policy: { Bmax: 2 } });
  for (const id of f.ids) await f.seal(id);
  assert.deepEqual(await aimd(f), [1, 0]);
  for (let i = 0; i < 5; i++) {
    assert.equal((await f.integrate(`a${i}`)).status, "accepted");
    assert.deepEqual(await aimd(f), i < 4 ? [1, i + 1] : [2, 0]);
  }
  await f.setTable({ [f.ids.join(",")]: 1 });
  const red = await f.integrate("red");
  assert.deepEqual([red.status, red.nodes.map(n => n.nodeId)], ["bisecting", ["F", "G"]]);
  assert.deepEqual(await aimd(f), [1, 0]);
});

test("O-B-6: a probe whose merge fails leaves the batch unresolved and inject-repair accepts a held member", async t => {
  const f = await batchFixture(t, { count: 2, policy: { B0: 2, Bmax: 4 } }), merges = await mergeShim(t, f);
  await sealAll(f);
  await f.setTable({ "A,B": 1 });
  const first = await f.integrate("top");
  assert.equal(await merges.calls(), 2);
  await merges.failFrom(3); // the solo probe of B is the only fresh merge left
  const done = (await drain(f, "probe")).at(-1);
  assert.deepEqual([done.status, byNode(done)], ["held_conflict", { A: "held_conflict", B: "held_conflict" }]);
  const s = await f.status(), receipt = await blob(f, s.nodes.A.receiptUri);
  assert.deepEqual([receipt.unresolved, receipt.failureSet, receipt.candidateCommit], ["error", ["A", "B"], s.candidates[first.candidateId].candidateCommit]);
  assert.ok((await Promise.all(receipt.verdicts.map(uri => blob(f, uri)))).some(r => r.verdict === "error"));
  assert.equal(s.candidates[first.candidateId].state, "red");
  const repaired = await f.call("inject-repair", { node: "B", expectedRev: s.graphRev, opId: "repair-b", patch: { prompt: "retry B" } });
  assert.equal(repaired.nodeId, "B::repair::e1");
});

test("gc keeps every chain pin while a batch bisects and removes all of them after the batch is published", async t => {
  const gc = async f => {
    let line;
    const code = await runCli(["gc", "--scope", "git", "--root", f.root, "--run", f.run], { cwd: f.workspace, env: {}, stdout: { write: text => { line = text; } } });
    assert.equal(code, 0, line);
    return JSON.parse(line).result;
  };
  const red = await batchFixture(t, wide);
  await sealAll(red);
  await red.setTable({ "A,B,C,D": 1 });
  await red.integrate("top");
  const pins = (await red.git("for-each-ref", "--format=%(refname)", cand)).split("\n");
  assert.equal(pins.length, 4);
  assert.deepEqual((await gc(red)).removed, []);
  assert.deepEqual((await red.git("for-each-ref", "--format=%(refname)", cand)).split("\n"), pins);

  const green = await batchFixture(t, wide);
  await sealAll(green);
  const done = await green.integrate("top");
  assert.deepEqual([done.status, done.nodes.length], ["accepted", 4]);
  const removed = (await gc(green)).removed;
  assert.equal(removed.filter(name => name.startsWith(cand)).length, 4);
  assert.equal(await green.git("for-each-ref", "--format=%(refname)", cand), "");
});

test("patching a member of a bisecting batch discards its candidates and returns the other members to sealed", async t => {
  const f = await batchFixture(t, wide);
  await sealAll(f);
  await f.setTable({ "A,B,C,D": 1 });
  assert.equal((await f.integrate("top")).status, "bisecting");
  const s = await f.status();
  await f.call("amend", { node: "B", expectedRev: s.graphRev, opId: "amend-b", patch: { exec: { prompt: "Write B v2" } } });
  const after = await f.status();
  assert.deepEqual(Object.values(after.candidates).map(c => c.state), ["discarded"]);
  for (const id of ["A", "C", "D"]) assert.deepEqual([after.nodes[id].status, after.nodes[id].attempt.candidateId], ["sealed", undefined]);
  assert.equal(after.nodes.B.status, "pending");
  await f.setTable({});
  const next = await f.integrate("again");
  assert.deepEqual([next.status, next.nodeId], ["accepted", "A"]);
});

test("a fresh probe whose second merge fails leaves no pin behind under its unused candidate id", async t => {
  const f = await batchFixture(t, wide), merges = await mergeShim(t, f);
  await sealAll(f);
  await f.setTable({ "A,B,C,D": 1 });
  await f.integrate("top");
  await merges.failFrom(7); // 4 chain merges, 1 for the solo probe of D, then the second merge of the {A,D} probe
  const done = (await drain(f, "probe")).at(-1), s = await f.status();
  assert.deepEqual(byNode(done), { A: "held_conflict", B: "held_conflict", C: "held_conflict", D: "held_conflict" });
  assert.equal((await blob(f, s.nodes.A.receiptUri)).unresolved, "error");
  const recorded = new Set(Object.values(s.candidates).flatMap(c => c.pinRefs));
  assert.deepEqual((await f.git("for-each-ref", "--format=%(refname)", cand)).split("\n").filter(name => !recorded.has(name)), []);
});

const members = (s, cid) => s.candidates[cid].orderedAttempts.map(a => a.nodeId);

test("a run that leaves Bmax at 1 writes no batch state", async t => {
  const f = await batchFixture(t, { count: 2, policy: {} });
  for (const id of f.ids) await f.seal(id);
  for (const id of f.ids) assert.deepEqual([(await f.integrate(`d${id}`)).nodes], [undefined]);
  const s = await f.status();
  assert.deepEqual(["currentBatchSize", "consecutiveGreen"].filter(k => k in s), []);
});

test("O-B-7: a node whose gate command differs is not batched with the head", async t => {
  const f = await batchFixture(t, { count: 4, policy: { B0: 4, Bmax: 4 }, extra: id => id === "C" ? { timeoutMs: 25000 } : {} });
  for (const id of f.ids) await f.seal(id);
  const first = await f.integrate("first"), second = await f.integrate("second"), s = await f.status();
  assert.deepEqual(members(s, first.candidateId), ["A", "B", "D"]);
  assert.deepEqual(members(s, second.candidateId), ["C"]);
  assert.deepEqual([first.status, second.status, (await f.integrate("done")).status], ["accepted", "accepted", "idle"]);
});

test("a host may use both X and X/m1 as op ids: both batches release every worker worktree", async t => {
  const f = await batchFixture(t, { count: 4, policy: { B0: 2, Bmax: 2 } });
  await sealAll(f);
  for (const opId of ["X", "X/m1"]) assert.equal((await f.integrate(opId)).status, "accepted");
  const workers = Object.values((await f.status()).worktrees).filter(w => w.kind === "worker");
  assert.deepEqual(workers.map(w => [w.nodeId, w.phase]).sort(), f.ids.map(id => [id, "released"]));
});
