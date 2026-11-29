import assert from "node:assert/strict";
import { test } from "node:test";
import { compileGraph } from "../scripts/graph/admission.mjs";
import { commandLine, decideTier, parseQuark, toGraphSpec } from "../scripts/ham/tier.mjs";

const gate = (file) => ["node", "--test", `test/${file}.test.mjs`];
const unit = (id, extra = {}) => ({
  id, writeScope: [`src/${id}.mjs`], gateArgv: gate(id), oracleScope: [`test/${id}.test.mjs`], estimatedMinutes: 10, ...extra,
});
const quark = (units, extra = {}) => ({ goal: "결제 모듈을 나눈다", units, ...extra });
// A clean local repository on a host that can spawn workers.
const clean = { scopeIsFile: {}, sensitive: false, dirtyOverlap: [], spawn: true, localFs: true, gitRepo: true };
const tierOf = (q, observed = clean) => {
  const parsed = parseQuark(q);
  assert.deepEqual(parsed.errors, []);
  return decideTier(parsed.quark, observed);
};

test("P7 three independent gated units on a clean repository run as a graph", () => {
  const decision = tierOf(quark([unit("api"), unit("cli"), unit("web")]));
  assert.equal(decision.tier, 3);
  assert.equal(decision.metrics.width, 3);
  assert.equal(decision.metrics.f, 1);
});

test("no units means no file change, a single file is direct", () => {
  assert.equal(tierOf(quark([])).tier, 0);
  assert.equal(tierOf(quark([unit("api")])).tier, 1);
});

test("E3 command lines quote only what the shell would split or expand", () => {
  assert.equal(commandLine(["node", "--test", "test/a.test.mjs"]), "node --test test/a.test.mjs");
  assert.equal(commandLine(["echo", "a b", "it's", "$HOME", ""]), "echo 'a b' 'it'\\''s' '$HOME' ''");
  assert.equal(commandLine(["echo", "a b"]), commandLine(["echo", "a b"]));
});

test("E4 two independent units under fifteen minutes stay sequential", () => {
  const decision = tierOf(quark([unit("api", { estimatedMinutes: 7 }), unit("cli", { estimatedMinutes: 7 })]));
  assert.equal(decision.tier, 2);
  assert.ok(decision.reasons.includes("estimatedMinutes"));
});

test("E5 a unit without a gate keeps the work sequential", () => {
  const { gateArgv, oracleScope, ...bare } = unit("cli", { estimatedMinutes: 8 });
  const decision = tierOf(quark([unit("api", { estimatedMinutes: 7 }), bare]));
  assert.equal(decision.tier, 2);
  assert.deepEqual(decision.missingGate, ["cli"]);
});

test("E6 a single unit that writes a directory is deep work", () => {
  assert.equal(tierOf(quark([unit("api", { writeScope: ["src/api"] })]), { ...clean, scopeIsFile: { "src/api": false } }).tier, 2);
});

test("E7 uncommitted changes inside the scopes keep the work out of the graph", () => {
  const decision = tierOf(quark([unit("api"), unit("cli"), unit("web")]), { ...clean, dirtyOverlap: ["src/api.mjs"] });
  assert.equal(decision.tier, 2);
  assert.ok(decision.reasons.includes("dirtyOverlap"));
});

test("E13 units that write the same file keep the work out of the graph", () => {
  const shared = unit("cli", { writeScope: ["src/api.mjs"] });
  const decision = tierOf(quark([unit("api"), shared, unit("web"), unit("db")]));
  assert.equal(decision.tier, 2);
  assert.deepEqual(decision.writeOverlap, [["api", "cli"]]);
});

test("E14 the graph spec fills empty prompts and bounds attempts", () => {
  const parsed = parseQuark(quark([unit("api"), unit("cli")])).quark;
  const spec = toGraphSpec(parsed);
  assert.equal(spec.limits.maxAttempts, 8);
  for (const node of spec.nodes) assert.ok(node.prompt.includes(node.id) && node.prompt.includes("결제 모듈을 나눈다"));
  assert.doesNotThrow(() => compileGraph(spec));
});

test("signals and sensitive paths mark a single file as deep work", () => {
  assert.equal(tierOf(quark([unit("api")], { signals: { stateMachine: true } })).tier, 2);
  assert.equal(tierOf(quark([unit("api")]), { ...clean, sensitive: true }).tier, 2);
});

test("the quark schema rejects what the graph or the receipt cannot use", () => {
  const errorsOf = (q) => parseQuark(q).errors;
  assert.ok(errorsOf(quark([unit("api", { goal: 1 })])).length > 0, "unknown unit field");
  assert.ok(errorsOf(quark(Array.from({ length: 17 }, (_, i) => unit(`u${i}`)))).length > 0, "17 units");
  assert.ok(errorsOf(quark([unit("api", { writeScope: ["../etc"] })])).length > 0, "parent path");
  assert.ok(errorsOf(quark([unit("api", { oracleScope: ["src"] })])).length > 0, "oracle inside a write scope");
  assert.ok(errorsOf(quark([{ ...unit("api"), oracleScope: undefined }])).length > 0, "gate without oracle scope");
  assert.ok(errorsOf(quark([unit("api"), unit("api")])).length > 0, "duplicate id");
  assert.ok(errorsOf(quark([unit("api", { dependsOn: ["ghost"] })])).length > 0, "unknown dependency");
  assert.ok(errorsOf({ ...quark([unit("api")]), goal: "가".repeat(6000) }).length > 0, "over 16,384 bytes");
  assert.ok(errorsOf(quark([unit("api", { oracleScope: ["test"] }), unit("cli")])).length > 0, "oracle scopes of two units overlap");
  const shared = { gateArgv: ["node", "--test"], oracleScope: ["test"] };
  assert.deepEqual(errorsOf(quark([unit("api", shared), unit("cli", shared)])), [], "one oracle shared by two units");
  assert.ok(errorsOf(quark([unit("api", shared), unit("cli", { ...shared, expect: "green" })])).length > 0, "shared oracle, different expect");
  assert.deepEqual(errorsOf(quark([unit("api")])), []);
  assert.equal(parseQuark(quark([unit("api")])).quark.units[0].expect, "red");
});
