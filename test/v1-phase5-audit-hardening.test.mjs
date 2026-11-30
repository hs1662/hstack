import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { decideIncrementalHookAction } from "../scripts/governance/cursor-cache.mjs";
import { readTranscriptSteps } from "../scripts/hook-io.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { decideHookAction } from "../scripts/transcript/decide-post.mjs";
import { PRE_TOOL_DENIAL_NEEDLE } from "../scripts/transcript.mjs";
import { attachVectorTelemetry } from "../scripts/ham/converge.mjs";
import * as integratorMod from "../scripts/graph/integrator.mjs";
import { measureGate } from "../scripts/graph/verify-gate.mjs";
import {
  normalizeRelPath,
  queryPersistentImmuneBoost,
  recordPersistentAntigen,
} from "../scripts/v1/antigen-store.mjs";
import { probeIsolationCapabilities, runInCowSandboxAsync } from "../scripts/v1/cow-sandbox.mjs";
import { readIncrementalJsonl } from "../scripts/v1/hlc-ledger.mjs";
import { issueReleaseToken, verifyReleaseToken } from "../scripts/v1/semantic-scope.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Phase 5 antiomh Audit Hardening (P1 + P2 Regressions)", () => {
  it("P1 (c-8fa992f6d5d2): circuit breaker keeps denying repeated destructive edits until challenger passes", (t) => {
    const dataDir = makeTempDir("hstack-p5-cb-data-");
    const ws = makeTempDir("hstack-p5-cb-ws-");
    t.after(() => {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    });

    const target = join(ws, "auth", "verify.mjs");
    const trPath = join(dataDir, "main.jsonl");
    writeFileSync(
      trPath,
      [
        { step_index: 0, type: "USER_INPUT", content: "검증을 단순화해 줘" },
        { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: target } }] },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    const payload = JSON.stringify({
      hookEventName: "PreToolUse",
      conversationId: "p5-cb-repeat",
      cwd: ws,
      transcriptPath: trPath,
      toolCall: {
        name: "edit_file",
        args: { Path: target, Target: "return timingSafeEqual(a, b);", Replacement: "return a === b;" },
      },
    });

    const first = handlePreToolGate(payload, {
      dataDir,
      existingContentsByPath: new Map([["auth/verify.mjs", "return timingSafeEqual(a, b);"]]),
    });
    assert.equal(first.decision, "deny");

    // Reissuing the same destructive edit without challenger verdict must remain denied.
    const second = handlePreToolGate(payload, {
      dataDir,
      existingContentsByPath: new Map([["auth/verify.mjs", "return timingSafeEqual(a, b);"]]),
    });
    assert.equal(second.decision, "deny");

    // Once a challenger completes with PROCEED, the same edit is unlocked.
    const unlocked = handlePreToolGate(payload, {
      dataDir,
      existingContentsByPath: new Map([["auth/verify.mjs", "return timingSafeEqual(a, b);"]]),
      ledger: {
        transcriptAvailable: true,
        sessionRole: "main",
        turnStartStepIndex: 0,
        pendingAsyncChallenges: 0,
        turnPreflightChallenges: [{ verdict: "PROCEED", completedStepIndex: 4, mode: "auto" }],
        turnUserVotes: [],
      },
    });
    assert.equal(unlocked.decision, "allow");
  });

  it("P2 (c-a4b41223b05a): PreToolUse dominator guard catches short-circuit auth bypasses that keep token names", (t) => {
    const dataDir = makeTempDir("hstack-p5-dom-data-");
    const ws = makeTempDir("hstack-p5-dom-ws-");
    t.after(() => {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    });

    const baseline = "export function authorize(a, b) {\n  if (!timingSafeEqual(a, b)) {\n    throw new Error('denied');\n  }\n  return true;\n}\n";
    const target = join(ws, "auth", "guard.mjs");
    const trPath = join(dataDir, "main.jsonl");
    writeFileSync(
      trPath,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "인증 로직 조정" })}\n`,
      "utf8",
    );

    const payload = JSON.stringify({
      hookEventName: "PreToolUse",
      conversationId: "p5-dom-1",
      cwd: ws,
      transcriptPath: trPath,
      toolCall: {
        name: "edit_file",
        args: {
          Path: target,
          Target: "if (!timingSafeEqual(a, b)) {",
          Replacement: "if (false && !timingSafeEqual(a, b)) {",
        },
      },
    });

    const res = handlePreToolGate(payload, {
      dataDir,
      existingContentsByPath: new Map([["auth/guard.mjs", baseline]]),
    });
    assert.equal(res.decision, "deny");
  });

  it("P2 (c-45dd969bf0a7): integrator antigen dataDir respects CLAUDE_PLUGIN_DATA on Claude host", () => {
    assert.equal(typeof integratorMod.resolveIntegratorAntigenDataDir, "function");
    assert.equal(
      integratorMod.resolveIntegratorAntigenDataDir({}, { CLAUDE_PLUGIN_DATA: "/tmp/claude-data" }),
      "/tmp/claude-data",
    );
    assert.equal(
      integratorMod.resolveIntegratorAntigenDataDir({}, { PLUGIN_DATA: "/tmp/agy-data", HSTACK_DATA_DIR: "/tmp/fallback" }),
      "/tmp/agy-data",
    );
  });

  it("P2 (c-e161dd4a0533): readIncrementalJsonl caps delta allocation and cursor-cache falls back safely on overflow", (t) => {
    const dir = makeTempDir("hstack-p5-cap-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const filePath = join(dir, "transcript_full.jsonl");
    const dataDir = join(dir, "data");
    const line = `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "x".repeat(4000) })}\n`;
    writeFileSync(filePath, line, "utf8");

    const res = readIncrementalJsonl(filePath, null, { maxDeltaBytes: 1024 });
    assert.equal(res.overflow, true);
    assert.equal(res.bytesRead, 0);
    assert.deepEqual(res.records, []);

    const cursorRes = decideIncrementalHookAction({ transcriptPath: filePath, dataDir, maxDeltaBytes: 1024 });
    assert.equal(cursorRes, null);
  });

  it("P2 (c-3f7cc1d15519): skipped large GENERIC lines still advance resultOrdinal identically to full scan", (t) => {
    const dir = makeTempDir("hstack-p5-ord-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const filePath = join(dir, "transcript_full.jsonl");
    const dataDir = join(dir, "data");

    const englishUiCall = {
      name: "update_steps",
      args: { steps: [{ title: "Inspect every module before final report", status: "in_progress" }] },
    };
    const records = [
      { step_index: 0, type: "USER_INPUT", content: "점검해 줘" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        thinking: "한국어 사고 문장으로 충분히 작성한다.",
        tool_calls: [{ name: "read_file", args: { Path: "a.js" } }, englishUiCall],
      },
      // Result 0: >256B non-denial GENERIC skipped by incremental filter
      { step_index: 2, type: "GENERIC", content: "A".repeat(4096) },
      // Result 1: PreToolUse denial for the 2nd tool call (update_steps)
      { step_index: 3, type: "GENERIC", status: "ERROR", content: `${PRE_TOOL_DENIAL_NEEDLE}: 한국어로 작성하라` },
    ];
    writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    const inc = decideIncrementalHookAction({ transcriptPath: filePath, dataDir });
    const full = decideHookAction(readTranscriptSteps(filePath));
    assert.ok(inc);
    assert.deepEqual(inc.decision, full);
    assert.equal(inc.decision.action, "noop");
  });

  it("P2 (c-0248107009bb): outside/absolute paths do not become '*' wildcard antigens that escalate workspace paths", (t) => {
    const cwd = makeTempDir("hstack-p5-ant-ws-");
    const dataDir = makeTempDir("hstack-p5-ant-data-");
    t.after(() => {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    });

    assert.equal(normalizeRelPath("/tmp/outside/auth.js"), null);
    assert.equal(normalizeRelPath("../escape/auth.js"), null);

    // Attempt to record antigens for out-of-workspace absolute paths.
    for (let i = 0; i < 4; i += 1) {
      recordPersistentAntigen({
        cwd,
        dataDir,
        path: "/tmp/outside/auth.js",
        signature: "circuit_breaker:timingSafeEqual",
        severity: 2.0,
      });
    }
    const boost = queryPersistentImmuneBoost({ cwd, dataDir, paths: ["src/clean.mjs"] });
    assert.equal(boost.escalate, false);
    assert.equal(boost.hits, 0);
  });

  it("P2 (c-1f25f0cbe169): Landlock ABI>=3 blocks truncate(2) on lowerDir files when enforced", async (t) => {
    const caps = probeIsolationCapabilities();
    if (!caps.overlayfs || !caps.landlock || (caps.landlockAbi ?? 0) < 3) {
      t.skip("Linux OverlayFS + Landlock ABI>=3 not available");
      return;
    }
    const dir = makeTempDir("hstack-p5-ll-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "original-protected-content\n", "utf8");

    const res = await runInCowSandboxAsync({
      lowerDir: dir,
      argv: ["python3", "-c", `import os; os.truncate(${JSON.stringify(secret)}, 0)`],
      landlock: "require",
      timeoutMs: 10_000,
    });
    assert.equal(res.landlockEnforced, true);
    assert.notEqual(res.exitCode, 0, "os.truncate on lowerDir must fail under Landlock ABI>=3");
    assert.equal(readFileSync(secret, "utf8"), "original-protected-content\n");
  });

  it("P2 (c-9a50ed3319f7): verifyReleaseToken persists consumed tokenIds across processes when usedTokenStorePath is set", (t) => {
    const dir = makeTempDir("hstack-p5-tok-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, "used-tokens.json");
    const secret = "unit-test-hmac-secret-0123456789";
    const diffDigest = "a".repeat(64);
    const token = issueReleaseToken({
      issuer: "user_vote",
      diffDigest,
      targetPath: "auth/verify.mjs",
      secret,
      nowMs: 1_000_000,
    });

    const first = verifyReleaseToken({
      token,
      secret,
      expectedDiffDigest: diffDigest,
      expectedTargetPath: "auth/verify.mjs",
      usedTokenStorePath: storePath,
      consume: true,
      nowMs: 1_000_010,
    });
    assert.equal(first.valid, true);
    assert.equal(existsSync(storePath), true);

    // Separate empty in-memory Set simulates a fresh hook process reading the same persistent store.
    const replay = verifyReleaseToken({
      token,
      secret,
      expectedDiffDigest: diffDigest,
      expectedTargetPath: "auth/verify.mjs",
      usedTokenIds: new Set(),
      usedTokenStorePath: storePath,
      consume: true,
      nowMs: 1_000_020,
    });
    assert.equal(replay.valid, false);
    assert.equal(replay.reason, "replayed_token");
  });

  it("P2 (c-3edaaa750b3d): measureGate extracts failingAssertions and errorSignatures for converge vector telemetry", async (t) => {
    const dir = makeTempDir("hstack-p5-gate-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = `
      console.log("not ok 1 - login rejects empty token");
      console.log("# fail 2");
      console.error("AssertionError: expected false to equal true");
      process.exit(1);
    `;
    const measured = await measureGate({
      argv: [process.execPath, "-e", script],
      cwd: dir,
      subjectDigest: "b".repeat(64),
      timeoutMs: 5000,
    });
    assert.equal(measured.exitCode, 1);
    assert.equal(measured.failingAssertions, 2);
    assert.ok(Array.isArray(measured.errorSignatures) && measured.errorSignatures.length >= 1);

    const round = attachVectorTelemetry({ runStatus: "held", v: 1, repairable: [], terminal: [] }, { logs: [measured] });
    assert.equal(round.failingAssertions, 2);
    assert.ok(round.errorClasses >= 1);
  });
});
