import assert from "node:assert/strict";
import { test } from "node:test";
import { closure, decide, key } from "../scripts/graph/bisect.mjs";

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
