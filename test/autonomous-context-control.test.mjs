import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { analyzeField } from "../scripts/analyzer.mjs";
import * as constants from "../scripts/governance/constants.mjs";
import { readTurnLedger } from "../scripts/governance/fact-ledger.mjs";
import * as handoffStore from "../scripts/governance/handoff-store.mjs";
import { evaluateThrashing } from "../scripts/governance/thrashing-detector.mjs";
import { parseClaudeTranscript } from "../scripts/host/claude-transcript.mjs";
import { handlePostInvocation } from "../scripts/post-invocation.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { extractHomeostasisObservation } from "../scripts/v1/homeostasis-guard.mjs";
import { createTempDir } from "./fixtures.mjs";

function toJsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

describe("autonomous context control & accurate token accounting", () => {
  it("prevents cross-step cache double counting, avoids baseline false positives, and clears alert after /compact", () => {
    const dataDir = createTempDir("hstack-acc-tokens-");
    const cid = "conv-cache-transition";

    // Step 1: cache miss baseline (112k input, 0 cache_read) -> effective 112k, baseline 112k, dynamic 0
    const s1 = handoffStore.updateSessionPollutionState({
      conversationId: cid,
      turnStartStepIndex: 0,
      stepIndex: 1,
      inputTokens: 112_000,
      cacheReadTokens: 0,
      failedExecutionsInTurn: 0,
      maxSingleFileEdits: 0,
      dataDir,
    });
    assert.equal(s1.effectiveContextTokens, 112_000);
    assert.equal(s1.baselineContextTokens, 112_000);
    assert.equal(s1.dynamicContextTokens, 0);
    assert.equal(s1.pollutionAlert, false);

    // Step 2: cache hit transition (3k input, 112.5k cache_read) -> must be 115.5k, NOT 224.5k!
    const s2 = handoffStore.updateSessionPollutionState({
      conversationId: cid,
      turnStartStepIndex: 0,
      stepIndex: 4,
      inputTokens: 3_000,
      cacheReadTokens: 112_500,
      failedExecutionsInTurn: 0,
      maxSingleFileEdits: 0,
      dataDir,
    });
    assert.equal(s2.effectiveContextTokens, 115_500);
    assert.equal(s2.dynamicContextTokens, 3_500);
    assert.equal(s2.pollutionAlert, false);

    // Step 3: high baseline cache-hit start (5k input, 135k cache_read = 140k < 200k hard, 0 dynamic) must stay quiet
    const sHighBase = handoffStore.updateSessionPollutionState({
      conversationId: "conv-high-baseline",
      turnStartStepIndex: 0,
      stepIndex: 1,
      inputTokens: 5_000,
      cacheReadTokens: 135_000,
      failedExecutionsInTurn: 0,
      maxSingleFileEdits: 0,
      dataDir,
    });
    assert.equal(sHighBase.effectiveContextTokens, 140_000);
    assert.equal(sHighBase.dynamicContextTokens, 0);
    assert.equal(sHighBase.pollutionAlert, false);

    // Step 4: dynamic growth exceeds 80k (effective 210k) -> alert turns ON
    const s3 = handoffStore.updateSessionPollutionState({
      conversationId: cid,
      turnStartStepIndex: 10,
      stepIndex: 12,
      inputTokens: 10_000,
      cacheReadTokens: 200_000,
      failedExecutionsInTurn: 0,
      maxSingleFileEdits: 0,
      dataDir,
    });
    assert.equal(s3.effectiveContextTokens, 210_000);
    assert.equal(s3.pollutionAlert, true);

    // Step 5: /compact shrinks context to 34k -> alert immediately clears and baseline recalibrates
    const s4 = handoffStore.updateSessionPollutionState({
      conversationId: cid,
      turnStartStepIndex: 15,
      stepIndex: 17,
      inputTokens: 4_000,
      cacheReadTokens: 30_000,
      failedExecutionsInTurn: 0,
      maxSingleFileEdits: 0,
      dataDir,
    });
    assert.equal(s4.effectiveContextTokens, 34_000);
    assert.equal(s4.baselineContextTokens, 34_000);
    assert.equal(s4.dynamicContextTokens, 0);
    assert.equal(s4.pollutionAlert, false);
  });

  it("extracts Claude cache_creation_input_tokens and computes unified effectiveContextTokens", () => {
    assert.equal(typeof constants.computeEffectiveContextTokens, "function");
    const claudeJsonl = toJsonl([
      {
        type: "user",
        uuid: "u1",
        message: { role: "user", content: "점검해줘" },
      },
      {
        type: "assistant",
        uuid: "a1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "확인했습니다." }],
          usage: {
            input_tokens: 5,
            cache_creation_input_tokens: 45_000,
            cache_read_input_tokens: 30_000,
            output_tokens: 100,
          },
        },
      },
    ]);

    const decoded = parseClaudeTranscript(claudeJsonl);
    assert.equal(decoded.available, true);
    const planner = decoded.events.find((e) => e.type === "PLANNER_RESPONSE");
    assert.equal(planner?.usage?.cache_creation_tokens, 45_000);

    const dir = createTempDir("hstack-claude-cc-");
    const transcriptPath = join(dir, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      toJsonl([
        { step_index: 0, type: "USER_INPUT", content: "확인" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          content: "완료",
          usage: {
            input_tokens: 5,
            cache_creation_tokens: 45_000,
            cache_read_tokens: 30_000,
            output_tokens: 100,
          },
        },
      ]),
    );
    const ledger = readTurnLedger(transcriptPath, dir, dir);
    assert.equal(ledger.latestTokens.cacheCreationTokens, 45_000);
    assert.equal(constants.computeEffectiveContextTokens(ledger.latestTokens), 75_005);
  });

  it("detects high-context thrashing during cache-hit sessions using effective context tokens", () => {
    const res = evaluateThrashing({
      inputTokens: 4_000,
      cacheReadTokens: 160_000,
      turnConsecutiveVerifyFailures: 2,
      turnVerifyFailures: 2,
    });
    assert.equal(res.thrashing, true);
    assert.ok(res.reasons.includes("high_tokens_consecutive_failures"));
  });

  it("deduplicates homeostasis stepping on repeated calls with the same planner stepIndex", () => {
    const dataDir = createTempDir("hstack-homeo-dedup-");
    const obs = extractHomeostasisObservation({
      langPurity: 0.9,
      inputTokens: 5_000,
      cacheReadTokens: 135_000,
      baselineContextTokens: 140_000,
    });
    assert.equal(obs.contextPressure, 0);

    const first = handoffStore.updateSessionPollutionState({
      conversationId: "conv-step-dedup",
      turnStartStepIndex: 0,
      stepIndex: 7,
      inputTokens: 5_000,
      cacheReadTokens: 135_000,
      homeostasisObservation: obs,
      dataDir,
    });
    const second = handoffStore.updateSessionPollutionState({
      conversationId: "conv-step-dedup",
      turnStartStepIndex: 0,
      stepIndex: 7,
      inputTokens: 5_000,
      cacheReadTokens: 135_000,
      homeostasisObservation: obs,
      dataDir,
    });
    assert.equal(first.homeostasis.step, 1);
    assert.equal(second.homeostasis.step, 1);
  });

  it("writes silent auto-checkpoint.json without clobbering manual latest.json and supports fallback load", () => {
    assert.equal(typeof handoffStore.saveAutoCheckpoint, "function");
    assert.equal(typeof handoffStore.readAutoCheckpoint, "function");

    const dataDir = createTempDir("hstack-autockpt-data-");
    const repoWithManual = createTempDir("hstack-autockpt-manual-");
    const repoAutoOnly = createTempDir("hstack-autockpt-only-");

    // 1. Preserve manual latest.json
    handoffStore.saveHandoffSnapshot({
      input: {
        objective: "수동 저장된 핵심 목표",
        verified_facts: ["수동 팩트"],
      },
      cwd: repoWithManual,
      conversationId: "conv-manual",
      dataDir,
    });
    handoffStore.saveAutoCheckpoint({
      cwd: repoWithManual,
      conversationId: "conv-manual",
      ledger: {
        sessionReadFiles: new Set(["src/a.mjs"]),
        turnWrittenFiles: new Set(["src/b.mjs"]),
        turnExecutions: [],
        latestTokens: { inputTokens: 8_000, cacheReadTokens: 170_000, outputTokens: 200 },
      },
      gitLedger: { gitRoot: "", gitBranch: "main", gitHead: "abc1234", gitDirtyFiles: new Set(["src/b.mjs"]) },
      dataDir,
    });
    const manualLoaded = handoffStore.loadHandoffSnapshot({ cwd: repoWithManual, dataDir });
    assert.equal(manualLoaded.ok, true);
    assert.equal(manualLoaded.snapshot.objective, "수동 저장된 핵심 목표");
    const autoCkpt = handoffStore.readAutoCheckpoint({ cwd: repoWithManual, dataDir });
    assert.ok(autoCkpt);
    assert.deepEqual(autoCkpt.machineEvidence.turnWrittenFiles, ["src/b.mjs"]);

    // 2. Fallback to auto-checkpoint.json when no manual latest.json exists
    handoffStore.saveAutoCheckpoint({
      cwd: repoAutoOnly,
      conversationId: "conv-auto",
      ledger: {
        sessionReadFiles: new Set(["src/x.mjs"]),
        turnWrittenFiles: new Set(["src/y.mjs"]),
        turnExecutions: [],
        latestTokens: { inputTokens: 6_000, cacheReadTokens: 185_000, outputTokens: 150 },
      },
      gitLedger: { gitRoot: "", gitBranch: "main", gitHead: "def5678", gitDirtyFiles: new Set(["src/y.mjs"]) },
      dataDir,
    });
    const fallbackLoaded = handoffStore.loadHandoffSnapshot({ cwd: repoAutoOnly, dataDir });
    assert.equal(fallbackLoaded.ok, true);
    assert.equal(fallbackLoaded.snapshot.sourceConversationId, "conv-auto");
    assert.deepEqual(fallbackLoaded.snapshot.machineEvidence.turnWrittenFiles, ["src/y.mjs"]);
  });

  it("injects proactive autonomous offload on high-context work turns while staying silent on simple questions and ham turns, with zero user-nudge wording", () => {
    const dataDir = createTempDir("hstack-offload-data-");
    const repo = createTempDir("hstack-offload-repo-");
    const transcriptPath = join(repo, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      toJsonl([
        { step_index: 0, type: "USER_INPUT", content: "초기 작업" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          content: "완료",
          input_tokens: 10_000,
          cache_read_tokens: 210_000,
          output_tokens: 300,
        },
      ]),
    );

    handoffStore.updateSessionPollutionState({
      conversationId: "conv-offload",
      turnStartStepIndex: 0,
      stepIndex: 1,
      inputTokens: 10_000,
      cacheReadTokens: 210_000,
      dataDir,
    });
    handoffStore.saveAutoCheckpoint({
      cwd: repo,
      conversationId: "conv-offload",
      ledger: {
        sessionReadFiles: new Set(["src/auth.mjs"]),
        turnWrittenFiles: new Set(["src/auth.mjs"]),
        turnExecutions: [],
        latestTokens: { inputTokens: 10_000, cacheReadTokens: 210_000, outputTokens: 300 },
      },
      gitLedger: { gitRoot: "", gitBranch: "main", gitHead: "abc1234", gitDirtyFiles: new Set(["src/auth.mjs"]) },
      dataDir,
    });

    // Complex work prompt -> injects proactive autonomous offload once
    const workRes = handlePreInvocation(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-offload",
        transcriptPath,
        cwd: repo,
        lastUserInput: "인증 미들웨어 버그 수정하고 회귀 테스트 추가해",
      }),
      { dataDir },
    );
    const workMessages = (workRes.injectSteps ?? []).map((s) => s.systemMessage?.systemMessage ?? "").join("\n");
    assert.ok(workMessages.includes(constants.AUTO_OFFLOAD_MARKER));
    assert.ok(workMessages.includes("hstack-worker"));

    // Simple question prompt on a fresh turn -> must NOT inject offload
    const qRes = handlePreInvocation(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-offload-q",
        transcriptPath,
        cwd: repo,
        lastUserInput: "방금 경고 문구는 왜 뜬 거야?",
      }),
      { dataDir },
    );
    const qMessages = (qRes.injectSteps ?? []).map((s) => s.systemMessage?.systemMessage ?? "").join("\n");
    assert.equal(qMessages.includes(constants.AUTO_OFFLOAD_MARKER), false);

    // /ham-mode prompt -> must NOT inject offload to avoid ham collision
    const hamRes = handlePreInvocation(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-offload-ham",
        transcriptPath,
        cwd: repo,
        lastUserInput: "/ham-mode 인증 미들웨어 버그 수정해",
      }),
      { dataDir },
    );
    const hamMessages = (hamRes.injectSteps ?? []).map((s) => s.systemMessage?.systemMessage ?? "").join("\n");
    assert.equal(hamMessages.includes(constants.AUTO_OFFLOAD_MARKER), false);

    // Zero user-nudge wording in POLLUTION_WARNING_LINE and still passes Korean analyzer
    assert.ok(constants.POLLUTION_WARNING_LINE.includes("[컨텍스트 열화 주의]"));
    assert.equal(constants.POLLUTION_WARNING_LINE.includes("새 세션으로 전환하는 것을 권장합니다"), false);
    assert.equal(analyzeField("content", constants.POLLUTION_WARNING_LINE).status, "korean");
  });

  it("enforces autonomous hstack-worker delegation in PreToolUse when thrashing auto-handoff is active, and unlocks after worker completion", () => {
    const dataDir = createTempDir("hstack-enforce-data-");
    const repo = createTempDir("hstack-enforce-repo-");
    mkdirSync(join(repo, "src"), { recursive: true });
    const targetFile = join(repo, "src", "app.mjs");
    writeFileSync(targetFile, "export const x = 1;\n");

    const transcriptPath = join(repo, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      toJsonl([
        { step_index: 0, type: "USER_INPUT", content: "app.mjs 버그 수정해" },
        { step_index: 1, type: "PLANNER_RESPONSE", content: "시도 중", input_tokens: 5_000, cache_read_tokens: 170_000 },
      ]),
    );

    const cid = "conv-enforce-worker";
    const effectiveCid = handoffStore.resolveEffectiveConversationKey(cid, repo);
    handoffStore.claimAutonomyTurnFlag({
      conversationId: effectiveCid,
      flagName: "autoHandoffTurns",
      turnKey: `${effectiveCid}:0`,
      dataDir,
    });

    // Direct edit before dispatching hstack-worker -> denied with autonomous delegation directive
    const denied = handlePreToolGate(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: cid,
        transcriptPath,
        cwd: repo,
        tool_name: "edit_file",
        tool_input: { Path: targetFile, Target: "export const x = 1;", Replacement: "export const x = 2;" },
      }),
      { dataDir },
    );
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /자가치유 격리 강제/);
    assert.match(denied.reason, /hstack-worker/);
    assert.ok(handoffStore.readAutoCheckpoint({ cwd: repo, dataDir }));

    // Once hstack-worker has completed in the turn, direct finalization edits are allowed
    const transcriptWithWorker = join(repo, "transcript-worker-done.jsonl");
    writeFileSync(
      transcriptWithWorker,
      toJsonl([
        { step_index: 0, type: "USER_INPUT", content: "app.mjs 버그 수정해" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              id: "call-w1",
              name: "invoke_subagent",
              args: { TypeName: "hstack-worker", Role: "팩트 기반 격리 작업자", Prompt: "수정" },
            },
          ],
        },
        { step_index: 2, type: "GENERIC", tool_call_id: "call-w1", status: "DONE", content: "완료" },
      ]),
    );
    const allowedAfterWorker = handlePreToolGate(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: cid,
        transcriptPath: transcriptWithWorker,
        cwd: repo,
        tool_name: "edit_file",
        tool_input: { Path: targetFile, Target: "export const x = 1;", Replacement: "export const x = 2;" },
      }),
      { dataDir },
    );
    assert.equal(allowedAfterWorker.decision, "allow");
  });
});
