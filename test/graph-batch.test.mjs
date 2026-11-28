import assert from "node:assert/strict";
import { test } from "node:test";
import { aimd as next, closure, decide, key } from "../scripts/graph/bisect.mjs";
import { batchFixture } from "./graph-batch-fixture.mjs";

// Drive decide() like the engine does: one verdict per call, from a table of hidden outcomes.
function run(size, red, { deps, budget } = {}) {
  const verdicts = {}, probes = [];
  for (;;) {
    const d = decide({ size, deps, verdicts, budget });
    if (!d.probe) return { ...d, probes };
    probes.push(d.probe);
    verdicts[key(d.probe)] = red(d.probe);
  }
}
const has = (...bad) => set => bad.every(i => set.includes(i)) ? "red" : "green";

test("O-B-2: a single culprit is found within log2(B) prefix probes and publishes the green prefix", () => {
  for (const culprit of [0, 1, 2, 3]) {
    const r = run(4, has(culprit));
    assert.deepEqual([r.outcome, r.blame, r.publish], ["culprit", [culprit], culprit], `culprit ${culprit}`);
    const prefixes = r.probes.filter(p => p.length > 0 && p.every((v, i) => v === i));
    assert.ok(prefixes.length <= 2, JSON.stringify(r.probes));
    assert.deepEqual(r.probes[0], [], "baseline first");
  }
});

test("O-B-4: a red baseline blames nobody", () => {
  assert.deepEqual(run(4, () => "red"), { outcome: "baseline", publish: 0, blame: [], probes: [[]] });
});

test("O-B-3: two members green alone and red together are an interaction", () => {
  const r = run(2, has(0, 1));
  assert.deepEqual([r.outcome, r.blame, r.publish], ["interaction", [0, 1], 0]);
});

test("ddmin shrinks an interacting pair out of a larger batch and publishes only a recorded green prefix", () => {
  const r = run(4, has(1, 3));
  assert.deepEqual([r.outcome, r.blame, r.publish], ["interaction", [1, 3], 0]);
});

test("O-B-6: every probe is dependency closed, and blame keeps the closure", () => {
  const deps = { 3: [1], 2: [0] };
  const r = run(4, set => set.includes(3) ? "red" : "green", { deps });
  for (const probe of r.probes) assert.deepEqual(closure(deps, probe), probe);
  assert.deepEqual(closure(deps, [3]), [1, 3]);
  assert.deepEqual([r.outcome, r.blame], ["interaction", [1, 3]]);
});

test("O-B-6: non-monotone, errored and over-budget histories are unresolved, never guessed", () => {
  const all = { outcome: "unresolved", publish: 0, blame: [0, 1, 2, 3] };
  assert.deepEqual(decide({ size: 4, verdicts: { "": "green", "0,1": "red", "0,1,2": "green" } }), { ...all, cause: "non-monotone" });
  assert.deepEqual(decide({ size: 4, verdicts: { "": "green", "0,1": "error" } }), { ...all, cause: "error" });
  assert.deepEqual(decide({ size: 4, verdicts: { "": "green", "0,1": "green" }, budget: 1 }), { ...all, cause: "budget" });
  assert.deepEqual(run(4, has(1, 3), { budget: 3 }), { ...all, cause: "budget", probes: [[], [0, 1], [0, 1, 2], [3]] });
});

const members = (s, cid) => s.candidates[cid].orderedAttempts.map(a => a.nodeId);
const aimd = async f => { const s = await f.status(); return [s.currentBatchSize ?? 1, s.consecutiveGreen ?? 0]; };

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

test("O-B-5: the AIMD step doubles every K greens up to Bmax and any red returns to 1", () => {
  const sizes = [];
  let state = [1, 0];
  for (let i = 0; i < 15; i++) { state = next(state[0], state[1], true, { Bmax: 4, K: 5 }); sizes.push(state[0]); }
  assert.deepEqual(sizes, [1, 1, 1, 1, 2, 2, 2, 2, 2, 4, 4, 4, 4, 4, 4]);
  assert.deepEqual(next(4, 3, false, { Bmax: 4, K: 5 }), [1, 0]);
  assert.deepEqual(next(3, 4, true, { Bmax: 4, K: 5 }), [4, 0]);
});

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
