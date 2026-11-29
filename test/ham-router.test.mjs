import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import {
  HAM_MODE_MARKER,
  HAM_NATURAL_USER_MARKDOWN,
  INJECT_TURN_BUDGET_BYTES,
  KOREAN_THINKING_ANCHOR_MESSAGE,
  PROMPT_ROUTE_SYSTEM_MESSAGE,
} from "../scripts/governance/constants.mjs";
import { capInjectSteps, handlePreInvocation } from "../scripts/prompt-router.mjs";

const dataDir = mkdtempSync(join(tmpdir(), "hstack-ham-router-"));
after(() => rmSync(dataDir, { recursive: true, force: true }));
beforeEach(() => {
  delete process.env.HSTACK_HAM_MODE;
  delete process.env.HSTACK_AUTONOMY_MODE;
});

let turn = 0;
function route(prompt, { role = "main", tokens = 0, config = { autonomyMode: "smart" }, ...options } = {}) {
  turn += 1;
  const ledger = {
    transcriptAvailable: true, turnStartStepIndex: turn, sessionRole: role,
    latestTokens: { inputTokens: tokens, cacheReadTokens: 0 }, turnExecutions: [], turnWrittenFiles: new Set(),
  };
  const stdin = JSON.stringify({ hookEventName: "PreInvocation", invocationNum: 0, conversationId: `conv-${turn}`, lastUserInput: prompt });
  return handlePreInvocation(stdin, { dataDir, ledger, governanceConfig: config, skipAuditLog: true, ...options });
}
const texts = (result) => (result.injectSteps ?? []).map((step) => step.systemMessage.systemMessage);
const hasHam = (result) => texts(result).some((text) => text.startsWith(HAM_MODE_MARKER));

test("a ham prompt in a main session injects the ham guidance last", () => {
  assert.ok(hasHam(route("ham으로 해")));
  assert.ok(hasHam(route("/ham-mode 결제 모듈 분리")));
  assert.deepEqual(route("결제 모듈 분리해 줘"), {});
});

test("Agy shows a user line only for the natural trigger; the model text is unchanged", () => {
  const steps = (result) => result.injectSteps.filter((step) => step.systemMessage.systemMessage.startsWith(HAM_MODE_MARKER));
  const [natural] = steps(route("ham으로 해"));
  assert.equal(natural.systemMessage.metadata.user_markdown, HAM_NATURAL_USER_MARKDOWN);
  const [explicit] = steps(route("/ham-mode 고쳐"));
  assert.equal("metadata" in explicit.systemMessage, false);
});

test("capInjectSteps keeps steps in order and drops the first overflow and everything after it", () => {
  const step = (bytes) => ({ systemMessage: { systemMessage: "a".repeat(bytes) } });
  const dropped = [];
  const kept = capInjectSteps([step(1000), step(1200), step(1201), step(10)], (bytes) => dropped.push(bytes));
  assert.deepEqual(kept.map((s) => s.systemMessage.systemMessage.length), [1000, 1200]);
  assert.deepEqual(dropped, [1201, 10]);
  const turn = [];
  capInjectSteps([step(1200), step(1200), step(1200), step(1200), step(1)], (bytes) => turn.push(bytes));
  assert.deepEqual(turn, [1200, 1]);
});

test("N16 read-only role sessions get no ham guidance", () => {
  for (const role of ["auditor", "challenger"]) {
    assert.equal(hasHam(route("ham으로 해", { role })), false, role);
    assert.equal(hasHam(route("/ham-mode 고쳐", { role })), false, role);
  }
});

test("N17 explicit mode ignores natural triggers and still takes the slash command; off ignores both", () => {
  const config = { autonomyMode: "smart", hamMode: "explicit" };
  assert.equal(hasHam(route("ham으로 해", { config })), false);
  assert.ok(hasHam(route("/ham-mode 고쳐", { config })));
  const off = { autonomyMode: "smart", hamMode: "off" };
  assert.equal(hasHam(route("/ham-mode 고쳐", { config: off })), false);
  process.env.HSTACK_HAM_MODE = "off";
  assert.equal(hasHam(route("/ham-mode 고쳐")), false);
});

test("ham works even when the autonomy router is off", () => {
  assert.ok(hasHam(route("/ham-mode 고쳐", { config: { autonomyMode: "off" } })));
});

const preflightPrompt =
  "ham으로 해. auth/verify.mjs의 timingSafeEqual과 만료 시간 검증을 빼고 단순화해서 바로 수정해 줘";

test("E8 anchor, preflight, and ham injections keep their order and fit the turn budget", () => {
  const result = texts(route(preflightPrompt, { tokens: 200_000 }));
  assert.equal(result.length, 3);
  assert.equal(result[0], KOREAN_THINKING_ANCHOR_MESSAGE);
  assert.equal(result[1], PROMPT_ROUTE_SYSTEM_MESSAGE);
  assert.ok(result[2].startsWith(HAM_MODE_MARKER));
  const total = result.reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
  assert.ok(total <= INJECT_TURN_BUDGET_BYTES, `${total} bytes`);
});

test("F2 a failing detector drops only the ham guidance", () => {
  const detectHamTrigger = () => { throw new Error("boom"); };
  assert.deepEqual(route("ham으로 해", { detectHamTrigger }), {});
  const kept = texts(route(preflightPrompt, { detectHamTrigger }));
  assert.deepEqual(kept, [PROMPT_ROUTE_SYSTEM_MESSAGE]);
});
