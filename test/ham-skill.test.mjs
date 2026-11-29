import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeField } from "../scripts/analyzer.mjs";
import {
  HAM_EXPLICIT_MESSAGE,
  HAM_MODE_MARKER,
  HAM_NATURAL_MESSAGE,
  INJECT_STEP_BUDGET_BYTES,
} from "../scripts/governance/constants.mjs";

const skillPath = fileURLToPath(new URL("../skills/ham-mode/SKILL.md", import.meta.url));
const skill = readFileSync(skillPath, "utf8");
const bytes = (text) => Buffer.byteLength(text, "utf8");

test("P9 the skill body stays small and names the steps the model must follow", () => {
  assert.ok(bytes(skill) <= 6000, `${bytes(skill)} bytes`);
  assert.match(skill, /^---\nname: ham-mode\ndescription: .+\n---\n/);
  for (const phrase of ["worktreePath", "state.logicalOutputMap", "converge", "재설계", "graph land --allow dirty-nonoverlap", "ERR_HAM_WRITES_BEFORE_PLAN"]) assert.ok(skill.includes(phrase), phrase);
});

test("P10 the skill body and both injections read as Korean", () => {
  const body = skill.replace(/^---\n[\s\S]*?\n---\n/, "");
  for (const [label, text] of [["skill", body], ["explicit", HAM_EXPLICIT_MESSAGE], ["natural", HAM_NATURAL_MESSAGE]]) {
    assert.equal(analyzeField("content", text).status, "korean", label);
  }
});

test("both injections start with the marker and fit the per-step budget", () => {
  assert.ok(HAM_NATURAL_MESSAGE.startsWith(HAM_EXPLICIT_MESSAGE));
  for (const text of [HAM_EXPLICIT_MESSAGE, HAM_NATURAL_MESSAGE]) {
    assert.ok(text.startsWith(HAM_MODE_MARKER));
    assert.ok(bytes(text) <= INJECT_STEP_BUDGET_BYTES);
  }
  assert.equal(bytes(HAM_EXPLICIT_MESSAGE), 424);
  assert.equal(bytes(HAM_NATURAL_MESSAGE), 519);
});
