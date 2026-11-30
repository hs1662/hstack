import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { analyzeField, analyzeUiTexts } from "../scripts/analyzer.mjs";
import { summarizeAuditRecords, parseAuditLines } from "../scripts/audit-report.mjs";
import { updateSessionPollutionState, readSessionState } from "../scripts/governance/handoff-store.mjs";
import { classifyCanaryTurn } from "../scripts/governance/language-canary.mjs";
import { classifyRisk } from "../scripts/governance/risk-classifier.mjs";
import { evaluateThrashing } from "../scripts/governance/thrashing-detector.mjs";
import { decideTier, parseQuark } from "../scripts/ham/tier.mjs";
import { handlePostInvocation } from "../scripts/post-invocation.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import {
  loadAntigenStore,
  normalizeRelPath,
  queryPersistentImmuneBoost,
  recordPersistentAntigen,
  resolveAntigenStorePath,
} from "../scripts/v1/antigen-store.mjs";
import {
  TIER_POLICY_ARMS,
  clampTierCalibration,
  computeOutcomeReward,
  createContextualBandit,
  extractTierContext,
  fitBanditFromAuditLog,
  recommendTierCalibration,
  selectBanditArm,
  updateBandit,
} from "../scripts/v1/contextual-bandit.mjs";
import {
  createHomeostasisState,
  extractHomeostasisObservation,
  stepHomeostasis,
  stripStructuredCode,
} from "../scripts/v1/homeostasis-guard.mjs";
import { buildAutoHandoffSystemMessage } from "../scripts/governance/constants.mjs";

function makeTempDir(prefix = "hstack-p4-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Phase 4 DR-05: single-source Unicode script guard across analyzer & language-canary", () => {
  it("catches non-Latin scripts and extended Latin European prose consistently in both analyzer and canary", () => {
    const drifts = [
      "この変更によりキャッシュの一貫性が保たれ、遅延が大幅に削減されます。",
      "此更改确保了缓存一致性，并显著降低了钩子执行延迟。",
      "Это изменение гарантирует согласованность кэша и снижает задержку.",
      "يضمن هذا التغيير اتساق ذاكرة التخزين المؤقت ويقلل زمن الاستجابة.",
      "Cette modification améliore résumé et fiabilité pour éviter les régressions.",
      "Diese Änderung überprüft die Ausführung und verhindert Rückschritte für alle Module.",
      "Esta actualización verifica la configuración y elimina regresiones en producción.",
      "먼저 설정 파일을 확인했습니다. However, the verification pipeline failed to detect the subtle race condition in the worker loop.",
    ];
    for (const sample of drifts) {
      const a = analyzeField("content", sample);
      const c = classifyCanaryTurn({ text: sample });
      assert.equal(a.status, "drifted", `analyzer should flag: ${sample}`);
      assert.equal(c.applicable, true, `canary should treat as applicable: ${sample}`);
      assert.equal(c.drift, true, `canary should flag: ${sample}`);
    }
  });

  it("catches non-Latin scripts in UI labels while preserving Korean and proper-noun tech labels", () => {
    assert.equal(analyzeUiTexts(["キャッシュの整合性を確認"]).status, "drifted");
    assert.equal(analyzeUiTexts(["验证数据库模式迁移"]).status, "drifted");
    assert.equal(analyzeUiTexts(["Проверка статуса сборки"]).status, "drifted");
    assert.equal(analyzeUiTexts(["유니코드 스크립트 가드 검증"]).status, "korean");
    assert.notEqual(analyzeUiTexts(["React Router"]).status, "drifted");
  });

  it("keeps false-positive rate strictly below 2% across 100 realistic Korean+tech code-switching prose samples", () => {
    const nouns = [
      "Node.js 22", "OverlayFS", "Landlock ABI v4", "PostgreSQL", "Redis",
      "React Server Components", "TypeScript 5.x", "GitHub Actions", "Cloudflare Workers", "Docker Compose",
    ];
    const actions = [
      "증분 바이트 커서로 지연 시간을 줄이고 원본 저장소를 보호했습니다.",
      "단위 테스트와 회귀 검증을 모두 실행해 오류가 없는 것을 확인했습니다.",
      "잠금 경합 상황에서도 실패 닫힘 원칙을 유지하도록 경계를 정리했습니다.",
      "베이지안 사후 확률 갱신으로 불안정 테스트의 오지목률을 낮췄습니다.",
      "시그니처 해시 비교를 통해 불필요한 하위 노드 재실행을 건너뛰었습니다.",
      "원자적 임시 파일 교체 방식으로 상태 파일 손상을 원천 차단했습니다.",
      "경로 정규화와 심볼릭 링크 조상 검증을 추가해 탈출 시도를 막았습니다.",
      "다국어 스크립트 분포를 단일 정본으로 통합해 이중 정규식을 없앴습니다.",
      "사전식 벡터 리아푸노프 제어기로 불필요한 조기 정지를 방지했습니다.",
      "항원 기억 반감기 감쇠를 적용해 반복 결함 경로의 감시를 강화했습니다.",
    ];
    const files = [
      "scripts/v1/homeostasis-guard.mjs", "scripts/v1/antigen-store.mjs",
      "scripts/v1/contextual-bandit.mjs", "scripts/analyzer/prose-rules.mjs",
      "scripts/governance/language-canary.mjs", "scripts/ham/tier.mjs",
    ];
    let falsePositives = 0;
    const total = 100;
    for (let i = 0; i < total; i += 1) {
      const noun = nouns[i % nouns.length];
      const action = actions[Math.floor(i / 10) % actions.length];
      const file = files[i % files.length];
      const text = `${noun} 환경에서 \`${file}\`의 \`classifyLanguageV1\`과 \`HTTP/2 JSONL\` 처리 경로를 점검하고 ${action}`;
      if (analyzeField("content", text).status === "drifted") falsePositives += 1;
    }
    const fpr = falsePositives / total;
    assert.ok(fpr < 0.02, `expected FPR < 2%, got ${(fpr * 100).toFixed(1)}% (${falsePositives}/${total})`);
  });
});

describe("Phase 4 DR-05: 5D CSD + CUSUM homeostasis controller wired into session state & thrashing", () => {
  it("keeps read-only turns neutral and escalates early_warning_csd -> distill_required on sustained decay", () => {
    const readOnlyObs = extractHomeostasisObservation({
      langPurity: 0.96,
      turnExecutions: [],
      hasCodeWrite: false,
      inputTokens: 15_000,
      cacheReadTokens: 10_000,
    });
    assert.equal(readOnlyObs.verifyProgress, 1);
    assert.equal(readOnlyObs.errorEntropy, 0);

    const dataDir = makeTempDir("hstack-p4-homeo-");
    try {
      const cid = "homeo-session-1";
      const trace = [
        { langPurity: 0.96, errorEntropy: 0.05, editCycleIndex: 0.0, contextPressure: 0.1, verifyProgress: 0.95 },
        { langPurity: 0.9, errorEntropy: 0.1, editCycleIndex: 0.05, contextPressure: 0.25, verifyProgress: 0.85 },
        { langPurity: 0.8, errorEntropy: 0.2, editCycleIndex: 0.15, contextPressure: 0.4, verifyProgress: 0.7 },
        { langPurity: 0.68, errorEntropy: 0.3, editCycleIndex: 0.25, contextPressure: 0.55, verifyProgress: 0.55 },
        { langPurity: 0.6, errorEntropy: 0.42, editCycleIndex: 0.35, contextPressure: 0.65, verifyProgress: 0.4 },
        { langPurity: 0.45, errorEntropy: 0.65, editCycleIndex: 0.55, contextPressure: 0.8, verifyProgress: 0.2 },
        { langPurity: 0.3, errorEntropy: 0.85, editCycleIndex: 0.8, contextPressure: 0.9, verifyProgress: 0.05 },
      ];
      const statuses = [];
      let lastState = null;
      for (let i = 0; i < trace.length; i += 1) {
        lastState = updateSessionPollutionState({
          conversationId: cid,
          turnStartStepIndex: i,
          inputTokens: 20_000 + i * 10_000,
          cacheReadTokens: 5_000,
          homeostasisObservation: trace[i],
          dataDir,
        });
        statuses.push(lastState.homeostasisStatus);
      }
      const earlyIdx = statuses.indexOf("early_warning_csd");
      const distillIdx = statuses.indexOf("distill_required");
      assert.ok(earlyIdx >= 0, `expected early_warning_csd in ${JSON.stringify(statuses)}`);
      assert.ok(distillIdx > earlyIdx, `expected distill_required after early_warning_csd in ${JSON.stringify(statuses)}`);
      assert.equal(lastState.pollutionAlert, true);

      const thrash = evaluateThrashing({
        turnVerifyFailures: 1,
        homeostasis: { status: lastState.homeostasisStatus, score: lastState.homeostasisScore, cusum: lastState.homeostasisCusum },
      });
      assert.equal(thrash.thrashing, true);
      assert.ok(thrash.reasons.includes("homeostasis_cusum_distill"));
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("honors requireConsecutiveDecline hysteresis option on oscillating scores", () => {
    let stStrict = createHomeostasisState({ requireConsecutiveDecline: true });
    const oscillating = [
      { langPurity: 0.95, errorEntropy: 0.05, editCycleIndex: 0, contextPressure: 0.1, verifyProgress: 0.95 },
      { langPurity: 0.72, errorEntropy: 0.25, editCycleIndex: 0.2, contextPressure: 0.35, verifyProgress: 0.65 },
      { langPurity: 0.74, errorEntropy: 0.22, editCycleIndex: 0.2, contextPressure: 0.35, verifyProgress: 0.68 },
      { langPurity: 0.62, errorEntropy: 0.35, editCycleIndex: 0.3, contextPressure: 0.5, verifyProgress: 0.5 },
    ];
    let last;
    for (const obs of oscillating) {
      last = stepHomeostasis(stStrict, obs);
      stStrict = last.state;
    }
    assert.notEqual(last.status, "early_warning_csd");
  });

  it("logs homeostasis state into session and audit.jsonl during PostInvocation", () => {
    const cwd = makeTempDir("hstack-p4-post-cwd-");
    const dataDir = makeTempDir("hstack-p4-post-data-");
    try {
      const transcriptPath = join(cwd, "transcript.jsonl");
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "USER_INPUT", content: "모듈 구조를 점검해 줘", step_index: 0 })}\n` +
          `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "모듈 경계와 테스트 계약을 모두 한국어로 확인했습니다.", step_index: 1 })}\n`,
      );
      const payload = JSON.stringify({
        hookEventName: "PostInvocation",
        conversationId: "post-homeo-1",
        transcriptPath,
        cwd,
      });
      handlePostInvocation(payload, { dataDir });
      const saved = readSessionState("post-homeo-1", dataDir);
      assert.equal(saved.homeostasisStatus, "stable");
      assert.equal(saved.homeostasis.step, 1, "PostInvocation must advance homeostasis exactly once per invocation");
      assert.ok(typeof saved.homeostasisScore === "number" && saved.homeostasisScore > 0.8);
      const auditRaw = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
      assert.match(auditRaw, /"homeostasis"/);
      assert.match(buildAutoHandoffSystemMessage({ reasons: ["homeostasis_cusum_distill"] }), /항상성 제어기\(CUSUM\)/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Phase 4 DR-05: persistent workspace-scoped antigen memory store & risk/gate escalation", () => {
  it("persists antigens per workspace, prunes past cap, decays over half-lives, and escalates classifyRisk", () => {
    const wsA = makeTempDir("hstack-p4-wsa-");
    const wsB = makeTempDir("hstack-p4-wsb-");
    const dataDir = makeTempDir("hstack-p4-ant-");
    try {
      const t0 = 1_700_000_000_000;
      recordPersistentAntigen({ cwd: wsA, dataDir, path: "src/helper.mjs", signature: "gate_reject:R8_AUDIT_REJECTED", severity: 1.0, nowMs: t0 });
      recordPersistentAntigen({ cwd: wsA, dataDir, path: "src/helper.mjs", signature: "gate_reject:R8_AUDIT_REJECTED", severity: 1.0, nowMs: t0 });

      // Workspace B must remain isolated from Workspace A.
      const qB = queryPersistentImmuneBoost({ cwd: wsB, dataDir, paths: ["src/helper.mjs"], nowMs: t0 });
      assert.equal(qB.escalate, false);
      assert.equal(qB.hits, 0);

      // Workspace A escalates non-sensitive path src/helper.mjs to TIER_1 in classifyRisk.
      const qA = queryPersistentImmuneBoost({ cwd: wsA, dataDir, paths: ["src/helper.mjs"], nowMs: t0 });
      assert.equal(qA.escalate, true);
      assert.deepEqual(qA.matchedPaths, ["src/helper.mjs"]);

      const risk = classifyRisk({ turnCodeWrittenFiles: new Set(["src/helper.mjs"]), antigenBoost: qA });
      assert.equal(risk.tier, "TIER_1");
      assert.ok(risk.reasons.includes("antigen_memory_escalated"));
      assert.deepEqual(risk.matchedAntigenFiles, ["src/helper.mjs"]);

      // After 3 half-lives (21 days), decayed boost drops below escalation floor.
      const qDecayed = queryPersistentImmuneBoost({
        cwd: wsA,
        dataDir,
        paths: ["src/helper.mjs"],
        nowMs: t0 + 21 * 24 * 60 * 60 * 1000,
      });
      assert.equal(qDecayed.escalate, false);

      // Cap pruning test (maxEntries = 4).
      for (let i = 0; i < 6; i += 1) {
        recordPersistentAntigen({
          cwd: wsB,
          dataDir,
          path: `src/f${i}.mjs`,
          signature: `sig_${i}`,
          severity: 0.5 + i * 0.2,
          nowMs: t0 + i * 1000,
          maxEntries: 4,
        });
      }
      const loadedB = loadAntigenStore({ cwd: wsB, dataDir });
      assert.equal(loadedB.entries.size, 4);
      assert.ok(resolveAntigenStorePath({ cwd: wsA, dataDir }) !== resolveAntigenStorePath({ cwd: wsB, dataDir }));
    } finally {
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("records antigen when pre-tool-gate circuit breaker blocks a destructive edit", () => {
    const cwd = makeTempDir("hstack-p4-cb-cwd-");
    const dataDir = makeTempDir("hstack-p4-cb-data-");
    try {
      const target = join(cwd, "src", "auth", "verify.mjs");
      mkdirSync(join(cwd, "src", "auth"), { recursive: true });
      const twentyFiveLines = Array.from({ length: 25 }, (_, i) => `export const line_${i} = ${i};`).join("\n") + "\n";
      const tenLines = Array.from({ length: 10 }, (_, i) => `export const line_${i} = ${i};`).join("\n") + "\n";
      writeFileSync(target, twentyFiveLines);
      const transcriptPath = join(cwd, "t.jsonl");
      writeFileSync(transcriptPath, `${JSON.stringify({ type: "USER_INPUT", content: "인증 코드 수정", step_index: 0 })}\n`);

      // Before antigen escalation, a 15-line deletion is below the default 25-line threshold -> allow.
      const beforePayload = JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "cb-ant-0",
        cwd,
        transcriptPath,
        toolCall: { name: "edit_file", args: { Path: target, Target: twentyFiveLines, Replacement: tenLines } },
      });
      assert.equal(handlePreToolGate(beforePayload, { dataDir, skipAuditLog: true }).decision, "allow");

      writeFileSync(target, "export function verify(a, b) { return timingSafeEqual(a, b); }\n");
      const payload = JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "cb-ant-1",
        cwd,
        transcriptPath,
        toolCall: {
          name: "edit_file",
          args: {
            Path: target,
            Target: "return timingSafeEqual(a, b);",
            Replacement: "return a === b;",
          },
        },
      });
      const res = handlePreToolGate(payload, { dataDir, skipAuditLog: true });
      assert.equal(res.decision, "deny");
      const boost = queryPersistentImmuneBoost({ cwd, dataDir, paths: ["src/auth/verify.mjs"] });
      assert.ok(boost.hits >= 1);
      assert.ok(boost.matchedAntigens.some((a) => a.signature === "circuit_breaker:timingSafeEqual"));

      // Escalate antigen boost for src/auth/verify.mjs and confirm destructiveDeleteLines halves from 25 to 12:
      // the same 15-line deletion must now be denied by handlePreToolGate.
      recordPersistentAntigen({ cwd, dataDir, path: "src/auth/verify.mjs", signature: "circuit_breaker:timingSafeEqual", severity: 1.2 });
      writeFileSync(target, twentyFiveLines);
      const shrinkPayload = JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "cb-ant-2",
        cwd,
        transcriptPath,
        toolCall: {
          name: "edit_file",
          args: { Path: target, Target: twentyFiveLines, Replacement: tenLines },
        },
      });
      const shrinkRes = handlePreToolGate(shrinkPayload, { dataDir, skipAuditLog: true });
      assert.equal(shrinkRes.decision, "deny", "escalated antigen must halve destructiveDeleteLines and block 15-line delete");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Phase 4 DR-05: contextual bandit (LinUCB & Thompson Sampling) tier calibration", () => {
  const gate = (id) => ["node", "--test", `test/${id}.test.mjs`];
  const unit = (id, extra = {}) => ({
    id,
    writeScope: [`src/${id}.mjs`],
    gateArgv: gate(id),
    oracleScope: [`test/${id}.test.mjs`],
    estimatedMinutes: 5,
    ...extra,
  });
  const cleanObs = { scopeIsFile: {}, sensitive: false, dirtyOverlap: [], spawn: true, localFs: true, gitRepo: true };

  it("enforces cold-start default guard below minSamples and never relaxes hard invariants", () => {
    const model = createContextualBandit({ minSamples: 20 });
    const ctx = [1, 0.25, 0.33, 1.0, 0, 0.22];
    for (let i = 0; i < 19; i += 1) {
      updateBandit(model, { arm: "aggressive", context: ctx, reward: 1.0 });
    }
    const cold = recommendTierCalibration(model, ctx);
    assert.equal(cold.coldStart, true);
    assert.equal(cold.arm, "default");
    assert.equal(cold.minEstimatedMinutes, 15);

    // Reaching 20 samples unlocks learned arm.
    updateBandit(model, { arm: "aggressive", context: ctx, reward: 1.0 });
    const warm = recommendTierCalibration(model, ctx);
    assert.equal(warm.coldStart, false);

    // Even aggressive calibration can never bypass hard invariants (missingGate, writeOverlap, dirtyOverlap).
    const parsed = parseQuark({
      goal: "병렬 단위 점검",
      units: [unit("a", { estimatedMinutes: 5 }), unit("b", { estimatedMinutes: 5 })],
    }).quark;
    assert.equal(decideTier(parsed, cleanObs).tier, 2); // 10 min < 15 default
    assert.equal(decideTier(parsed, cleanObs, { calibration: TIER_POLICY_ARMS.aggressive }).tier, 3); // 10 min >= 8 calibrated
    assert.equal(
      decideTier(parsed, { ...cleanObs, dirtyOverlap: ["src/a.mjs"] }, { calibration: TIER_POLICY_ARMS.aggressive }).tier,
      2,
    );
    const clamped = clampTierCalibration({ minParallelFraction: 0.01, minEstimatedMinutes: 1, maxEdgeDensity: 99 });
    assert.equal(clamped.minParallelFraction, 0.45);
    assert.equal(clamped.minEstimatedMinutes, 8);
    assert.equal(clamped.maxEdgeDensity, 1.8);
  });

  it("learns optimal arm from audit.jsonl ham_outcome records deterministically (LinUCB & seeded Thompson)", () => {
    const dataDir = makeTempDir("hstack-p4-bandit-");
    try {
      const auditPath = join(dataDir, "audit.jsonl");
      const ctx = extractTierContext(
        { units: [unit("a", { estimatedMinutes: 5 }), unit("b", { estimatedMinutes: 5 })] },
        cleanObs,
        { width: 2, f: 1, d: 0, estimatedMinutes: 10 },
      );
      const lines = [];
      for (let i = 0; i < 30; i += 1) {
        const arm = i % 2 === 0 ? "balanced" : "strict";
        const passed = arm === "balanced";
        const reward = computeOutcomeReward({ passed, durationMs: passed ? 12_000 : 120_000, conflictCount: passed ? 0 : 2 });
        lines.push(
          JSON.stringify({
            ts: new Date(1_700_000_000_000 + i * 60_000).toISOString(),
            event: "ham_outcome",
            eventType: "ham_outcome",
            arm,
            context: ctx,
            passed,
            reward,
          }),
        );
      }
      writeFileSync(auditPath, `${lines.join("\n")}\n`, "utf8");

      const model = fitBanditFromAuditLog(dataDir, { minSamples: 20, alpha: 0.1 });
      const rec1 = selectBanditArm(model, ctx, { algorithm: "linucb" });
      const rec2 = selectBanditArm(model, ctx, { algorithm: "linucb" });
      assert.deepEqual(rec1, rec2);
      assert.equal(rec1.coldStart, false);
      assert.equal(rec1.arm, "balanced");

      const ts1 = selectBanditArm(model, ctx, { algorithm: "thompson", seed: 42 });
      const ts2 = selectBanditArm(model, ctx, { algorithm: "thompson", seed: 42 });
      assert.deepEqual(ts1, ts2);

      // Verify audit-report safely aggregates ham_outcome records without crashing.
      const parsedAudit = parseAuditLines(readFileSync(auditPath, "utf8"));
      const summary = summarizeAuditRecords(parsedAudit);
      assert.equal(summary.overview.eventCounts.ham_outcome, 30);

      // Security regressions: prototype-pollution arm filtering, O(N) unclosed backticks, and posix path normalization.
      const safeModel = createContextualBandit({ arms: ["__proto__", "constructor", "balanced"] });
      assert.deepEqual(safeModel.arms, ["balanced"]);
      assert.equal(Object.getPrototypeOf(safeModel.state), null);

      const pathological = "`a".repeat(25_000) + " 한국어 문장 확인";
      const t0 = performance.now();
      const stripped = stripStructuredCode(pathological);
      assert.ok(performance.now() - t0 < 250, "stripStructuredCode must stay linear on repeated backticks");
      assert.match(stripped, /한국어/);

      assert.equal(normalizeRelPath("src//nested/./a.mjs"), "src/nested/a.mjs");
      assert.equal(normalizeRelPath("../escape.mjs"), null);
      assert.equal(normalizeRelPath("/etc/passwd"), null);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
