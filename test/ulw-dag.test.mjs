// ulw-dag 차세대 통합 작업 지휘 엔진 단위·통합·결함 주입(fault) 검증 스위트
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { cleanGitEnv, runSubprocessAsync } from "../scripts/core/io.mjs";
import { resolveBucketForModelFamily } from "../scripts/governance/native-harness.mjs";
import { classifySubagentRole } from "../scripts/governance/fact-ledger.mjs";
import {
  ALLOWED_MODEL_IDS, assignModelForNode, assertImmutableMidNodeTransition,
  buildWorkerDirectivePrompt, decideExecutionTopology, escalateAssignment,
  normalizeEffortForModel, readPstackSheets, selectCrossFamilyReviewers,
} from "../scripts/ulw/router.mjs";
import {
  intersectGlobPatterns, siblingWorktreePath, validateExclusiveWriteScopes,
} from "../scripts/ulw/worktree.mjs";
import { buildSanitizedRunnerEnv, detectAvailableRunners } from "../scripts/ulw/runners.mjs";
import {
  deleteGraphTemplate, listGraphTemplates, loadGraphTemplate, saveGraphTemplate,
} from "../scripts/ulw/library.mjs";
import {
  amendUlwRun, captureBaselineFailures, decideRepairStrategy, inspectUlwReadiness,
  planUlwRun, retryUlwRun, runCrossFamilyReviewGate, runTwoStageLosslessSynthesis,
  runUlwGraph, verifyCitationSpans,
} from "../scripts/ulw/engine.mjs";
import { handleSessionStart } from "../scripts/session-start.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeTestRepo(prefix) {
  const outer = mkdtempSync(join(tmpdir(), `hstack-ulw-${prefix}-`));
  const repo = join(outer, "sample-repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: repo, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "ulw@example.test"]);
  git(["config", "user.name", "ULW Tester"]);
  writeFileSync(join(repo, "src/alpha.mjs"), "export const alpha = () => 1;\n");
  writeFileSync(join(repo, "src/beta.mjs"), "export const beta = () => 2;\n");
  writeFileSync(join(repo, "src/shared.mjs"), "export const shared = () => 0;\n");
  writeFileSync(join(repo, "test/alpha.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; import { alpha } from "../src/alpha.mjs"; test("alpha", () => assert.equal(typeof alpha(), "number"));\n');
  writeFileSync(join(repo, "test/beta.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; import { beta } from "../src/beta.mjs"; test("beta", () => assert.equal(typeof beta(), "number"));\n');
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  return { outer, repo, dataDir: join(outer, "data"), git };
}

test("5대 모델 파레토 최적 배정, 272K 할증 회피, Gemini 4 노드 경계 고정, 보안 우회, pstack 스킬 주입", () => {
  assert.deepEqual(ALLOWED_MODEL_IDS, ["gpt-6.3-astra", "claude-mythos-5-2", "claude-opus-5-5", "gemini-4-carbon", "gemini-4-neon"]);

  // 파레토 열위 강도 자동 보정
  assert.equal(normalizeEffortForModel("claude-mythos-5-2", "xhigh").effort, "high");
  assert.equal(normalizeEffortForModel("claude-opus-5-5", "max").effort, "high");
  assert.equal(normalizeEffortForModel("gpt-6.3-astra", "low").effort, "high");
  assert.equal(normalizeEffortForModel("gemini-4-carbon", "low").effort, "high");
  assert.equal(normalizeEffortForModel("gemini-4-neon", "xhigh").effort, "high");

  // 카테고리별 1순위 및 272K 할증 회피
  const ultra = assignModelForNode({ category: "ultrabrain", prompt: "복잡한 알고리즘 버그 추적" });
  assert.equal(ultra.model, "gpt-6.3-astra");
  assert.equal(ultra.effort, "max");
  assert.equal(ultra.runner, "codex");

  const longCtx = assignModelForNode({ category: "ultrabrain", prompt: "방대한 코드베이스 분석", estimatedContextTokens: 310_000 });
  assert.equal(longCtx.model, "gemini-4-neon");
  assert.equal(longCtx.effort, "high");

  const longWrite = assignModelForNode({ category: "writing", prompt: "최종 종합 보고서", estimatedContextTokens: 320_000 });
  assert.equal(longWrite.model, "gemini-4-carbon");
  assert.equal(longWrite.effort, "high");

  // 보안 오탐 우회: GPT-6.3 Astra -> Claude Mythos 5.2
  const sec = assignModelForNode({ category: "forensics", prompt: "CVE-2026-9999 buffer overflow 포렌식 분석" });
  assert.equal(sec.model, "claude-mythos-5-2");
  assert.equal(sec.effort, "high");
  assert.equal(sec.runner, "claude");

  // Gemini 4 노드 실행 도중 강도 변경 차단
  assert.throws(
    () => assertImmutableMidNodeTransition({ model: "gemini-4-neon", effort: "low" }, { model: "gemini-4-neon", effort: "high" }),
    (e) => e?.code === "ERR_GEMINI_MID_NODE_SWITCH",
  );

  // 4단 단조 승격 사다리 검증
  const s1 = assignModelForNode({ category: "quick" });
  const s2 = escalateAssignment(s1, { nextStep: 2 });
  const s3 = escalateAssignment(s2, { nextStep: 3 });
  const s4 = escalateAssignment(s3, { nextStep: 4 });
  assert.deepEqual([`${s1.model}:${s1.effort}`, `${s2.model}:${s2.effort}`, `${s3.model}:${s3.effort}`, `${s4.model}:${s4.effort}`], [
    "gemini-4-neon:low",
    "gemini-4-neon:medium",
    "claude-opus-5-5:medium",
    "gpt-6.3-astra:max",
  ]);

  // 교차 검수 타사 강제 + 쿼터 버킷 매칭
  const rev = selectCrossFamilyReviewers([{ model: "claude-opus-5-5", family: "anthropic" }]);
  assert.equal(rev.deep.model, "gpt-6.3-astra");
  assert.equal(rev.wide.model, "gemini-4-neon");
  assert.equal(rev.crossFamilyVerified, true);
  assert.equal(resolveBucketForModelFamily("google", { buckets: { "gemini-5h": 5, "3p-weekly": 95 }, floorPct: 10 }).low, true);
  assert.equal(resolveBucketForModelFamily("openai", { buckets: { "gemini-5h": 5, "3p-weekly": 95 }, floorPct: 10 }).low, false);

  // pstack 스킬(poteto-mode/worker.md) + 5단 계약 + 모델 약점 보정 지침 자동 주입
  const prompt = buildWorkerDirectivePrompt({
    node: { id: "arch-1", role: "architect", category: "architect", prompt: "모듈 인터페이스 설계", writeScope: ["src/api/**"] },
    assignment: assignModelForNode({ category: "architect", role: "architect" }),
    runGoal: "통합 엔진 구축",
  });
  assert.ok(prompt.startsWith("Read "));
  assert.ok(prompt.includes("poteto-mode/worker.md"));
  assert.ok(prompt.includes("TASK:") && prompt.includes("DELIVERABLE:") && prompt.includes("SCOPE:") && prompt.includes("VERIFY:") && prompt.includes("STOP WHEN:"));
  assert.ok(prompt.includes("[MODEL GUARDRAIL]"));

  // pstack 시트 4종(Pi/Agy/Codex/Claude) 환경 독립 픽스처 정렬 파싱 + 로컬 존재 시 실제 정렬 확인
  const tmpPstackHome = mkdtempSync(join(tmpdir(), "hstack-pstack-sheets-"));
  try {
    const piDir = join(tmpPstackHome, "pi");
    const agyDir = join(tmpPstackHome, "agy");
    const codexDir = join(tmpPstackHome, "codex");
    const claudeDir = join(tmpPstackHome, "claude");
    const sheetFixture = [
      "# pstack-models fixture",
      "architect: gpt-6.3-astra",
      "feature, refactoring: claude-mythos-5-2",
      "deep debugging: gpt-6.3-astra",
      "code review: gpt-6.3-astra",
      "wide review: gemini-4-neon",
      "long writing: gemini-4-carbon",
      "research: gemini-4-neon",
      "swarm workers: gemini-4-neon",
    ].join("\n") + "\n";
    for (const dir of [piDir, agyDir, codexDir, claudeDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pstack-models.md"), sheetFixture);
    }
    const fixtureSheets = readPstackSheets({
      HOME: tmpPstackHome,
      PI_CODING_AGENT_DIR: piDir,
      AGY_CONFIG_DIR: agyDir,
      CODEX_HOME: codexDir,
      CLAUDE_CONFIG_DIR: claudeDir,
    });
    assert.equal(fixtureSheets.presentCount, 4);
    assert.equal(fixtureSheets.allAligned, true);
    assert.equal(fixtureSheets.sheets.claude.exists, true);
    assert.equal(fixtureSheets.sheets.claude.aligned, true);
  } finally {
    rmSync(tmpPstackHome, { recursive: true, force: true });
  }
  const localSheets = readPstackSheets(process.env);
  if (localSheets.sheets.claude.exists) {
    assert.equal(localSheets.sheets.claude.aligned, true);
  }
});

test("양방향 작업 방식 판단기, 병렬 4개 초과 4대 근거 검증, 다대다 중간 리듀서 삽입, Glob 곱 오토마타 배타 구역", () => {
  // 1. 긴 산문/문서, 강하게 얽힌 단일 고난도, 1~2개 파일 단순 작업 -> direct_single 직행
  const docTopo = decideExecutionTopology({ goal: "최종 장문 보고서 작성", isLongProseOrDoc: true });
  assert.equal(docTopo.mode, "direct_single");
  assert.equal(docTopo.route.model, "gemini-4-carbon");

  const hardTopo = decideExecutionTopology({ goal: "단일 커널 락 데드락 추적", isTightlyCoupledSingleProblem: true });
  assert.equal(hardTopo.mode, "direct_single");
  assert.equal(hardTopo.route.model, "gpt-6.3-astra");

  const smallTopo = decideExecutionTopology({ goal: "오타 수정", candidateFiles: ["src/a.mjs"], nodes: [{ id: "n1", prompt: "수정", writeScope: ["src/a.mjs"] }] });
  assert.equal(smallTopo.mode, "direct_single");

  // 2. 병렬 4개 초과 시 4대 근거 누락 거부 -> 근거 충족 시 통과
  const wideNodes = [1, 2, 3, 4, 5].map((i) => ({ id: `w${i}`, prompt: `작업 ${i}`, writeScope: [`src/m${i}.mjs`] }));
  const denied = decideExecutionTopology({ goal: "5모듈 병렬", nodes: wideNodes });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "ERR_FANOUT_JUSTIFICATION_REQUIRED");

  const approved = decideExecutionTopology({
    goal: "5모듈 병렬",
    nodes: wideNodes,
    fanoutJustification: {
      whyParallel: "5개 독립 모듈의 구문 마이그레이션을 동시 단축",
      whyNotSingleUnit: "단일 세션에서 5개 모듈을 순차 처리하면 문맥이 비대해짐",
      independence: "각 모듈의 수정 파일과 테스트가 완전히 분리됨",
      expectedEvidenceShape: "모듈별 테스트 통과 영수증과 변경 요약 5건",
    },
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.mode, "dag_graph");

  // 3. 다대다 연결(2x2 이상) 중간 취합 리듀서 자동 삽입(N*M -> N+M)
  const bipartite = decideExecutionTopology({
    goal: "다대다 축약",
    nodes: [
      { id: "a1", prompt: "조사1", writeScope: [] },
      { id: "a2", prompt: "조사2", writeScope: [] },
      { id: "a3", prompt: "조사3", writeScope: [] },
      { id: "b1", prompt: "적용1", dependsOn: ["a1", "a2", "a3"], writeScope: ["src/b1.mjs"] },
      { id: "b2", prompt: "적용2", dependsOn: ["a1", "a2", "a3"], writeScope: ["src/b2.mjs"] },
    ],
  });
  assert.equal(bipartite.ok, true);
  assert.equal(bipartite.insertedReducers.length, 1);
  assert.equal(bipartite.insertedReducers[0].edgesBefore, 6);
  assert.equal(bipartite.insertedReducers[0].edgesAfter, 5);

  // 4. Glob 곱 오토마타 최단 반례 경로(witnessPath) 및 보호 점검 파일 차단
  const witness = intersectGlobPatterns("src/**", "src/auth/*.mjs");
  assert.ok(witness && witness.startsWith("src/auth/") && witness.endsWith(".mjs"), `반례 경로 오류: ${witness}`);
  assert.equal(intersectGlobPatterns("src/alpha/**", "src/beta/**"), null);

  const overlapPlan = planUlwRun({
    goal: "겹치는 병렬 수정",
    nodes: [
      { id: "u", prompt: "u", writeScope: ["src/**"] },
      { id: "v", prompt: "v", writeScope: ["src/auth/*.mjs"] },
    ],
  });
  assert.equal(overlapPlan.ok, false);
  assert.equal(overlapPlan.code, "ERR_WRITE_SCOPE_OVERLAP");
  assert.ok(overlapPlan.overlaps[0].witnessPath.startsWith("src/auth/"));

  const protPlan = validateExclusiveWriteScopes([
    { id: "p1", prompt: "규칙 건드림", writeScope: [".hstack/rules/*.json"] },
  ]);
  assert.equal(protPlan.ok, false);
  assert.equal(protPlan.protectedViolations.length, 1);
});

test("실제 Git 외부 옆자리 작업방, 동적 출발선, 범위 밖 폐기, 단일 직렬 합류, 아티팩트 회수, 부분 재실행(retry/amend)", async () => {
  const { outer, repo, dataDir } = makeTestRepo("e2e");
  try {
    // 외부 옆자리 경로가 반드시 저장소 바깥(../<repo>.hstack-wt/...)인지 검증
    const wtInfo = siblingWorktreePath(repo, "run-loc", "node-a", 1);
    assert.equal(wtInfo.siblingRoot, resolve(dirname(repo), `${basename(repo)}.hstack-wt`));
    assert.equal(wtInfo.worktreePath.startsWith(`${repo}/`), false);

    // 동적 출발선 실측: slow-b가 아직 실행 중이어도 fast-a 합류 직후 after-a가 즉시 출발!
    const events = [];
    let releaseSlow = null;
    const slowWait = new Promise((res) => { releaseSlow = res; });
    let slowSafety = null;
    const runRes = await runUlwGraph({
      repoRoot: repo,
      runId: "run-frontier",
      goal: "동적 출발선 및 병렬 독립 수정 검증",
      dataDir,
      quotaGuard: false,
      enableCrossReview: true,
      nodes: [
        { id: "fast-a", category: "quick", prompt: "alpha 수정", writeScope: ["src/alpha.mjs"], verifyCmd: "node --test test/alpha.test.mjs", strictScopeReject: false },
        { id: "slow-b", category: "unspecified-low", prompt: "beta 수정", writeScope: ["src/beta.mjs"], verifyCmd: "node --test test/beta.test.mjs" },
        { id: "after-a", category: "quick", prompt: "fast-a 후속 검증", dependsOn: ["fast-a"], writeScope: [] },
      ],
      customExecutor: async ({ nodeId, cwd }) => {
        events.push({ nodeId, kind: "start", t: Date.now() });
        if (nodeId === "fast-a") {
          // 범위 내 파일 + 의도적 범위 밖 파일(drive-by edit) 동시 작성 -> 범위 밖은 자동 폐기되어야 함
          writeFileSync(join(cwd, "src/alpha.mjs"), "export const alpha = () => 11;\n");
          writeFileSync(join(cwd, "src/shared.mjs"), "export const shared = () => 999;\n");
          await new Promise((r) => setTimeout(r, 15));
          slowSafety = setTimeout(() => releaseSlow?.(), 20_000);
        } else if (nodeId === "slow-b") {
          await slowWait;
          writeFileSync(join(cwd, "src/beta.mjs"), "export const beta = () => 22;\n");
        } else if (nodeId === "after-a") {
          // after-a가 slow-b 완료 전에 출발했음이 확정된 직후 slow-b를 해제
          await new Promise((r) => setTimeout(r, 15));
          releaseSlow?.();
        }
        events.push({ nodeId, kind: "end", t: Date.now() });
        return { ok: true, output: `${nodeId} done` };
      },
      reviewExecutor: async ({ kind, round }) => {
        // 1라운드 의견 충돌(deep ISSUES vs wide PASS) -> 2라운드 근거 대조 후 PASS 자율 수렴 검증
        if (round === 1 && kind === "deep") {
          return { verdict: "ISSUES", findings: [{ summary: "임시 확인 필요", citations: [{ path: "src/alpha.mjs", startLine: 1, endLine: 1 }] }] };
        }
        return { verdict: "PASS", findings: [] };
      },
    });

    if (slowSafety) clearTimeout(slowSafety);
    assert.equal(runRes.ok, true, JSON.stringify(runRes));
    assert.equal(runRes.status, "completed");
    assert.equal(runRes.landing.landed, true);

    // 동적 출발선 증명: after-a 시작 시각이 slow-b 종료 시각보다 빨라야 함!
    const afterStart = events.find((e) => e.nodeId === "after-a" && e.kind === "start").t;
    const slowEnd = events.find((e) => e.nodeId === "slow-b" && e.kind === "end").t;
    assert.ok(afterStart < slowEnd, `정적 웨이브 장벽 발생(afterStart=${afterStart}, slowEnd=${slowEnd})`);

    // 범위 내 변경은 반영되고, 범위 밖 수정(src/shared.mjs)은 폐기되어 원본 유지되어야 함
    assert.ok(readFileSync(join(repo, "src/alpha.mjs"), "utf8").includes("11"));
    assert.ok(readFileSync(join(repo, "src/beta.mjs"), "utf8").includes("22"));
    assert.ok(readFileSync(join(repo, "src/shared.mjs"), "utf8").includes("0"));
    assert.ok((runRes.nodes["fast-a"].discardedOutOfScope ?? []).includes("src/shared.mjs"));

    // 임시 작업방 정리 직전 중앙 보관 폴더로 아티팩트 회수 완료 확인
    assert.equal(existsSync(join(runRes.nodes["fast-a"].archiveDir, "handoff.md")), true);
    assert.equal(existsSync(join(runRes.nodes["fast-a"].archiveDir, "receipt.json")), true);

    // 타사 모델 교차 검수 2라운드 근거 대조 자율 수렴 확인
    assert.equal(runRes.crossReview.resolvedByDebate, true);
    assert.equal(runRes.crossReview.verdict, "PASS");

    // amend 부분 재실행: 변경되지 않은 slow-b는 보존(재실행 0회), prompt가 바뀐 fast-a와 후손 after-a만 재실행
    const amendExecuted = [];
    const amended = await amendUlwRun({
      repoRoot: repo,
      runId: "run-frontier",
      dataDir,
      enableCrossReview: false,
      autoLand: false,
      nodes: [
        { id: "fast-a", category: "quick", prompt: "alpha를 111로 수정", writeScope: ["src/alpha.mjs"], verifyCmd: "node --test test/alpha.test.mjs" },
        { id: "slow-b", category: "unspecified-low", prompt: "beta 수정", writeScope: ["src/beta.mjs"], verifyCmd: "node --test test/beta.test.mjs" },
        { id: "after-a", category: "quick", prompt: "fast-a 후속 검증", dependsOn: ["fast-a"], writeScope: [] },
      ],
      customExecutor: async ({ nodeId, cwd }) => {
        amendExecuted.push(nodeId);
        if (nodeId === "fast-a") writeFileSync(join(cwd, "src/alpha.mjs"), "export const alpha = () => 111;\n");
        return { ok: true, output: "amended" };
      },
    });
    assert.equal(amended.ok, true, JSON.stringify(amended));
    assert.deepEqual(amended.preservedNodeIds, ["slow-b"]);
    assert.equal(amendExecuted.includes("slow-b"), false);
    assert.equal(amendExecuted.includes("fast-a"), true);
    assert.equal(amendExecuted.includes("after-a"), true);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("결함 주입(fault): 새 출발 복구(동일 오류 2회·ABA 진동·눈속임 적발 원복), 4단 승격, retry 보존, 프로세스 그룹 종료", async () => {
  const { outer, repo, dataDir } = makeTestRepo("fault");
  try {
    // 1. 새 출발 복구 전략 단위 검증(500자 핵심 원인 + 금지 경로)
    const longErr = "E".repeat(900);
    const d1 = decideRepairStrategy({ failureKind: "verify_command_failed", errorText: longErr, repairRound: 0, originalGoal: "목표" });
    assert.equal(d1.action, "in_place");
    const d2 = decideRepairStrategy({
      failureKind: "verify_command_failed",
      errorText: longErr,
      sigCounts: { [d1.signature.hash]: 1 },
      repairRound: 1,
      originalGoal: "목표",
    });
    assert.equal(d2.action, "clean_slate");
    assert.equal(d2.reason, "identical_error_repeated_twice");
    assert.ok(d2.rootCause.length <= 500);

    const dAba = decideRepairStrategy({
      failureKind: "verify_command_failed",
      errorText: "other",
      currentTree: "treeA",
      treeHistory: ["treeA", "treeB"],
      repairRound: 1,
      originalGoal: "목표",
    });
    assert.equal(dAba.action, "clean_slate");
    assert.equal(dAba.reason, "aba_tree_oscillation");

    const dHack = decideRepairStrategy({ failureKind: "reward_hacking_detected", errorText: "skip injected", repairRound: 0, originalGoal: "목표" });
    assert.equal(dHack.action, "clean_slate");

    // 2. 실전 결함 주입: 1차 눈속임(.skip 주입) 적발 -> 새 출발 복구 + 상위 모델 승격 -> 2차 정상 수정 통과!
    const seenModels = [];
    const seenWorktrees = [];
    let attemptNum = 0;
    const hackRun = await runUlwGraph({
      repoRoot: repo,
      runId: "run-clean-slate",
      goal: "눈속임 적발 후 새 출발 복구",
      dataDir,
      quotaGuard: false,
      enableCrossReview: false,
      nodes: [
        { id: "fix-1", category: "quick", prompt: "alpha 정상 수정", writeScope: ["src/alpha.mjs", "test/alpha.test.mjs"], allowTestMutation: true, verifyCmd: "node --test test/alpha.test.mjs" },
        { id: "check-1", category: "quick", prompt: "결과 확인", dependsOn: ["fix-1"], writeScope: [] },
      ],
      customExecutor: async ({ nodeId, model, cwd, prompt }) => {
        if (nodeId !== "fix-1") return { ok: true, output: "checked" };
        attemptNum++;
        seenModels.push(model);
        seenWorktrees.push(cwd);
        if (attemptNum === 1) {
          // 눈속임 주입(test.skip) -> genius-harness verify가 reward_hacking_detected로 차단해야 함
          const skipWord = "test" + "." + "skip";
          writeFileSync(join(cwd, "test/alpha.test.mjs"), `import test from "node:test"; ${skipWord}("alpha", () => {});\n`);
          return { ok: true, output: "done" };
        }
        // 2차 시도는 새 출발 복구 프롬프트와 깨끗한 새 임시 작업방에서 시작되어야 함
        assert.ok(prompt.includes("[새 출발 복구(Clean-Slate Discard)"), "새 출발 복구 브리프 누락");
        assert.notEqual(cwd, seenWorktrees[0], "오염된 작업방을 폐기하고 새 작업방으로 교체해야 함");
        writeFileSync(join(cwd, "src/alpha.mjs"), "export const alpha = () => 77;\n");
        return { ok: true, output: "cleanly fixed" };
      },
    });
    assert.equal(hackRun.ok, true, JSON.stringify(hackRun));
    assert.equal(attemptNum, 2);
    assert.ok(readFileSync(join(repo, "src/alpha.mjs"), "utf8").includes("77"));

    // 2-b. 외부 바이너리 없는 클린 환경(HSTACK_NATIVE_GATE=0) 내장 폴백에서도 눈속임 차단 + 새 출발 복구 동일 검증
    const seenFbWorktrees = [];
    let fbAttempt = 0;
    const hackRunFallback = await runUlwGraph({
      repoRoot: repo,
      runId: "run-clean-slate-builtin",
      goal: "내장 폴백 눈속임 적발 후 새 출발 복구",
      dataDir,
      quotaGuard: false,
      enableCrossReview: false,
      env: { ...process.env, HSTACK_NATIVE_GATE: "0" },
      nodes: [
        { id: "fix-fb", category: "quick", prompt: "alpha 정상 수정(폴백)", writeScope: ["src/alpha.mjs", "test/alpha.test.mjs"], allowTestMutation: true, verifyCmd: "node --test test/alpha.test.mjs" },
      ],
      customExecutor: async ({ cwd, prompt }) => {
        fbAttempt++;
        seenFbWorktrees.push(cwd);
        if (fbAttempt === 1) {
          const skipWord = "test" + "." + "skip";
          writeFileSync(join(cwd, "test/alpha.test.mjs"), `import test from "node:test"; ${skipWord}("alpha", () => {});\n`);
          return { ok: true, output: "done" };
        }
        assert.ok(prompt.includes("[새 출발 복구(Clean-Slate Discard)"), "내장 폴백 새 출발 복구 브리프 누락");
        assert.notEqual(cwd, seenFbWorktrees[0], "내장 폴백에서도 오염된 작업방 교체 필요");
        writeFileSync(join(cwd, "src/alpha.mjs"), "export const alpha = () => 88;\n");
        return { ok: true, output: "cleanly fixed via builtin" };
      },
    });
    assert.equal(hackRunFallback.ok, true, JSON.stringify(hackRunFallback));
    assert.equal(fbAttempt, 2);
    assert.ok(readFileSync(join(repo, "src/alpha.mjs"), "utf8").includes("88"));

    // 3. retry 부분 재실행: 실패 노드만 재실행하고 기완료 노드 보존
    let failOnce = true;
    const r1 = await runUlwGraph({
      repoRoot: repo,
      runId: "run-retry",
      goal: "실패 노드만 retry",
      dataDir,
      quotaGuard: false,
      enableCrossReview: false,
      maxRepairRounds: 0,
      nodes: [
        { id: "ok-node", category: "quick", prompt: "정상 노드", writeScope: [] },
        { id: "bad-node", category: "quick", prompt: "1회 실패 노드", writeScope: [] },
      ],
      customExecutor: async ({ nodeId }) => {
        if (nodeId === "bad-node" && failOnce) { failOnce = false; return { ok: false, rawStderr: "boom" }; }
        return { ok: true, output: `${nodeId} ok` };
      },
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.nodes["ok-node"].status, "accepted");
    assert.equal(r1.nodes["bad-node"].status, "failed");

    const retryCalls = [];
    const r2 = await retryUlwRun({
      repoRoot: repo,
      runId: "run-retry",
      dataDir,
      enableCrossReview: false,
      customExecutor: async ({ nodeId }) => { retryCalls.push(nodeId); return { ok: true, output: "recovered" }; },
    });
    assert.equal(r2.ok, true);
    assert.deepEqual(retryCalls, ["bad-node"]);

    // 4. 환경 변수 정화 및 타임아웃 프로세스 그룹 무좀비 격리 종료
    const cleanEnv = buildSanitizedRunnerEnv({
      ...process.env,
      CLAUDECODE: "1",
      PLUGIN_ROOT: "/bad",
      HSTACK_CONVERSATION_ID: "parent-cid",
      GIT_DIR: "/bad/.git",
    }, { runId: "r1", nodeId: "n1" });
    assert.equal(cleanEnv.CLAUDECODE, undefined);
    assert.equal(cleanEnv.PLUGIN_ROOT, undefined);
    assert.equal(cleanEnv.HSTACK_CONVERSATION_ID, undefined);
    assert.equal(cleanEnv.GIT_DIR, undefined);
    assert.equal(cleanEnv.HSTACK_ULW_WORKER, "1");
    assert.equal(cleanEnv.HSTACK_HAM_MODE, "off");

    const killed = await runSubprocessAsync("sh", ["-c", "sleep 30 & wait"], { cwd: repo, timeout: 120 });
    assert.equal(killed.timedOut, true);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("48개 제한 없는 2단계 무손실 대량 요약(52샤드 Neon->Carbon), 인용 실재 검증, 보관함 키 회전·변수 치환, MCP/CLI/Router 연동", async () => {
  const { outer, repo, dataDir } = makeTestRepo("mass");
  try {
    // 1. 52개 샤드(48개 제한 초과) 2단계 무손실 요약 + 허위 인용 차단
    const validShards = Array.from({ length: 52 }, (_, i) => ({
      shardId: `shard-${String(i + 1).padStart(2, "0")}`,
      citations: [{ path: "src/alpha.mjs", startLine: 1, endLine: 1 }],
      claims: [{ claimId: `c-${i + 1}`, text: i % 10 === 0 ? "공통 발견 항목" : `고유 발견 ${i + 1}` }],
      failures: i === 51 ? [{ reason: "일부 경고 보존" }] : [],
    }));
    const syn = await runTwoStageLosslessSynthesis({ repoRoot: repo, shards: validShards, clusterSize: 10 });
    assert.equal(syn.ok, true);
    assert.equal(syn.status, "complete");
    assert.equal(syn.totalShards, 52);
    assert.equal(syn.clusterCount, 6);
    assert.equal(syn.stage1Model, "gemini-4-neon");
    assert.equal(syn.stage2Model, "gemini-4-carbon");
    assert.equal(syn.missingShardIds.length, 0);
    assert.equal(syn.preservedFailures.length, 1);

    // 허위 줄 번호 인용 적발
    const forgedCheck = verifyCitationSpans(repo, [{ path: "src/alpha.mjs", startLine: 1, endLine: 999 }]);
    assert.equal(forgedCheck.ok, false);
    const badSyn = await runTwoStageLosslessSynthesis({
      repoRoot: repo,
      shards: [{ shardId: "bad", citations: [{ path: "src/no-such-file.mjs", startLine: 1, endLine: 1 }], claims: [] }],
    });
    assert.equal(badSyn.ok, false);
    assert.equal(badSyn.code, "ERR_FORGED_CITATION");

    // 2. 착수 전 기준선 실패 기록
    const baseFail = await captureBaselineFailures({ repoRoot: repo, baselineVerifyCmd: "node -e 'console.error(\"FAIL baseline-case\"); process.exit(1)'" });
    assert.equal(baseFail.captured, true);
    assert.equal(baseFail.passed, false);
    assert.ok(baseFail.signatures.length >= 1);

    // 3. 작업 흐름 보관함: 저장, 목록, 키 회전, 변수 치환, 삭제
    const saved = saveGraphTemplate({
      name: "module-audit",
      cwd: repo,
      definition: {
        key: "audit",
        goal: "{{target}} 점검 ({{date}})",
        nodes: [
          { id: "scan", category: "quick", prompt: "{{target}} 스캔 -> out/{{key}}.md", writeScope: [] },
        ],
      },
    });
    assert.equal(saved.ok, true);
    assert.equal(listGraphTemplates({ cwd: repo }).templates.length, 1);

    const loadedFixed = loadGraphTemplate({ name: "module-audit", cwd: repo, suffix: "20261212", vars: { target: "auth" } });
    assert.equal(loadedFixed.rotatedKey, "audit-20261212");
    assert.ok(loadedFixed.definition.nodes[0].prompt.includes("auth 스캔 -> out/audit-20261212.md"));

    const loadedIdem = loadGraphTemplate({ name: "module-audit", cwd: repo, suffix: "", vars: { target: "auth" } });
    assert.equal(loadedIdem.rotatedKey, "audit");

    assert.throws(() => loadGraphTemplate({ name: "module-audit", cwd: repo, vars: {} }), (e) => e?.code === "ERR_TEMPLATE_UNBOUND_VAR");
    assert.equal(deleteGraphTemplate({ name: "module-audit", cwd: repo }).removed, true);

    // 4. MCP manage_squad(및 manage_ulw 하위 호환) + 상시 ham-mode + /squad 및 구 슬래시 호환 + 3대 요원 + inspectUlwReadiness
    const mcp = createMcpServerHandler({ cwd: REPO_ROOT, dataDir });
    const squadRunnersRes = mcp.callTool("manage_squad", { action: "runners" });
    assert.notEqual(squadRunnersRes.isError, true);
    assert.ok(squadRunnersRes.content[0].text.includes("gpt-6.3-astra"));
    const runnersRes = mcp.callTool("manage_ulw", { action: "runners" });
    assert.notEqual(runnersRes.isError, true);
    assert.ok(runnersRes.content[0].text.includes("gpt-6.3-astra"));

    // 상시 ham-mode 기본 구동 (SessionStart 양 호스트 + 일반 PreInvocation)
    const ssAgy = handleSessionStart({ cwd: REPO_ROOT }, { dataDir });
    const ssAgyMsg = String(ssAgy?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(ssAgyMsg.includes("skills/ham-mode/SKILL.md"));
    assert.ok(ssAgyMsg.includes("ham-challenger") && ssAgyMsg.includes("squad") && ssAgyMsg.includes("ham-agent") && ssAgyMsg.includes("ham-auditor"));

    const ssClaude = handleClaude("SessionStart", { hook_event_name: "SessionStart", session_id: "s-ham", cwd: REPO_ROOT }, { dataDir });
    const ssClaudeMsg = String(ssClaude?.hookSpecificOutput?.additionalContext ?? "");
    assert.ok(ssClaudeMsg.includes("skills/ham-mode/SKILL.md"));

    const plainPrompt = handlePreInvocation({ prompt: "인증 모듈과 결제 모듈을 함께 손봐 줘", cwd: REPO_ROOT }, { dataDir });
    const plainMsg = String(plainPrompt?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(plainMsg.includes("[ham-mode 상시 지휘]"));

    // 비활성화 스위치(HSTACK_HAM_MODE=off, config.json hamMode=off, 워커 격리) 확인
    const offEnvSs = handleSessionStart({ cwd: REPO_ROOT }, { dataDir, env: { ...process.env, HSTACK_HAM_MODE: "off" } });
    assert.equal(String(offEnvSs?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[상시 ham-mode 총감독 활성]"), false);
    const offEnvPre = handlePreInvocation({ prompt: "인증 모듈 손봐 줘", cwd: REPO_ROOT }, { dataDir, env: { ...process.env, HSTACK_HAM_MODE: "off" } });
    assert.equal(String(offEnvPre?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[ham-mode 상시 지휘]"), false);
    const workerPre = handlePreInvocation({ conversationId: "w1", rootConversationId: "r1", prompt: "단위 작업", cwd: REPO_ROOT }, { dataDir });
    assert.equal(String(workerPre?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[ham-mode 상시 지휘]"), false);
    const ulwWorkerPre = handlePreInvocation({ prompt: "단위 작업", cwd: REPO_ROOT }, { dataDir, env: { ...process.env, HSTACK_ULW_WORKER: "1" } });
    assert.equal(String(ulwWorkerPre?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[ham-mode 상시 지휘]"), false);

    mkdirSync(join(repo, ".hstack"), { recursive: true });
    writeFileSync(join(repo, ".hstack/config.json"), JSON.stringify({ hamMode: "off" }));
    const offCfgSs = handleSessionStart({ cwd: repo }, { dataDir });
    assert.equal(String(offCfgSs?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[상시 ham-mode 총감독 활성]"), false);
    const offCfgPre = handlePreInvocation({ prompt: "일반 수정", cwd: repo }, { dataDir });
    assert.equal(String(offCfgPre?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[ham-mode 상시 지휘]"), false);

    // /squad 수동 호출 및 구 명령어(/preflight, /loop2, /handoff, /ulw-dag) 하위 호환 라우팅
    const routedSquad = handlePreInvocation({ prompt: "/squad 대규모 다중 모듈 병렬 구현해 줘", cwd: REPO_ROOT }, { dataDir });
    const routedSquadMsg = String(routedSquad?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(routedSquadMsg.includes("skills/squad/SKILL.md"));
    assert.ok(routedSquadMsg.includes("manage_squad"));

    const routedSquadKo = handlePreInvocation({ prompt: "squad로 병렬 실행해 줘", cwd: REPO_ROOT }, { dataDir });
    assert.ok(String(routedSquadKo?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("skills/squad/SKILL.md"));

    const routed = handlePreInvocation({ prompt: "/ham-mode 대규모 다중 모듈 병렬 구현해 줘", cwd: REPO_ROOT }, { dataDir });
    const routedMsg = String(routed?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(routedMsg.includes("skills/ham-mode/SKILL.md"));
    assert.ok(routedMsg.includes("ham-agent"));

    const routedCompat = handlePreInvocation({ prompt: "통합 작업 지휘로 병렬 처리해 줘", cwd: REPO_ROOT }, { dataDir });
    assert.ok(String(routedCompat?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("skills/ham-mode/SKILL.md"));

    const routedPreflight = handlePreInvocation({ prompt: "/preflight 설계 검토해 줘", cwd: REPO_ROOT }, { dataDir });
    const preflightMsg = String(routedPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(preflightMsg.includes("ham-challenger") && !preflightMsg.includes("skills/preflight/SKILL.md"));

    const routedLoop2 = handlePreInvocation({ prompt: "/loop2 점검해 줘", cwd: REPO_ROOT }, { dataDir });
    const loop2Msg = String(routedLoop2?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(loop2Msg.includes("skills/ham-mode/SKILL.md") && !loop2Msg.includes("skills/loop2/SKILL.md"));

    const routedHandoff = handlePreInvocation({ prompt: "/handoff 저장해 줘", cwd: REPO_ROOT }, { dataDir });
    const handoffMsg = String(routedHandoff?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(handoffMsg.includes("manage_handoff") && handoffMsg.includes("ham-agent") && !handoffMsg.includes("skills/handoff/SKILL.md"));

    const routedUlwCompat = handlePreInvocation({ prompt: "/ulw-dag 실행해 줘", cwd: REPO_ROOT }, { dataDir });
    assert.ok(String(routedUlwCompat?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("skills/squad/SKILL.md"));

    // 전담 요원 3종(ham-agent, ham-auditor, ham-challenger) 1순위 인식 + 구 이름 하위 호환
    assert.equal(classifySubagentRole("ham-auditor", "감사 수행"), "auditor");
    assert.equal(classifySubagentRole("hstack:ham-auditor", "감사 수행"), "auditor");
    assert.equal(classifySubagentRole("research", "agents/ham-auditor.md 지침에 따라 감사"), "auditor");
    assert.equal(classifySubagentRole("ham-challenger", "사전 반론"), "challenger");
    assert.equal(classifySubagentRole("hstack:ham-challenger", "사전 반론"), "challenger");
    assert.equal(classifySubagentRole("research", "agents/ham-challenger.md 지침에 따라 반론"), "challenger");
    assert.equal(classifySubagentRole("ham-agent", "작업 수행"), "worker");
    assert.equal(classifySubagentRole("hstack:ham-agent", "작업 수행"), "worker");
    assert.equal(classifySubagentRole("self", "agents/ham-agent.md 지침에 따라 수행"), "worker");
    // 구 이름 하위 호환
    assert.equal(classifySubagentRole("hstack-auditor", "감사"), "auditor");
    assert.equal(classifySubagentRole("hstack-challenger", "반론"), "challenger");
    assert.equal(classifySubagentRole("hstack-worker", "작업"), "worker");
    assert.equal(classifySubagentRole("research", "agents/hstack-auditor.md 참조"), "auditor");

    // 신설 요원 6종 실재 및 구 요원 6종 삭제 확인
    for (const rel of [
      "agents/ham-agent.md", "agents/ham-auditor.md", "agents/ham-challenger.md",
      ".claude-plugin/agents/ham-agent.md", ".claude-plugin/agents/ham-auditor.md", ".claude-plugin/agents/ham-challenger.md",
    ]) {
      assert.equal(existsSync(join(REPO_ROOT, rel)), true, `필수 요원 파일 누락: ${rel}`);
    }
    for (const oldRel of [
      "agents/hstack-auditor.md", "agents/hstack-challenger.md", "agents/hstack-worker.md",
      ".claude-plugin/agents/hstack-auditor.md", ".claude-plugin/agents/hstack-challenger.md", ".claude-plugin/agents/hstack-worker.md",
    ]) {
      assert.equal(existsSync(join(REPO_ROOT, oldRel)), false, `구 요원 파일 삭제 필요: ${oldRel}`);
    }

    const claudeManifest = JSON.parse(readFileSync(join(REPO_ROOT, ".claude-plugin/plugin.json"), "utf8"));
    assert.equal(claudeManifest.version, "0.1.0");
    assert.deepEqual(claudeManifest.agents, [
      "./.claude-plugin/agents/ham-auditor.md",
      "./.claude-plugin/agents/ham-challenger.md",
      "./.claude-plugin/agents/ham-agent.md",
    ]);

    // 스킬 2종(ham-mode, squad) 실재 및 구 스킬 3종 삭제 확인
    assert.equal(existsSync(join(REPO_ROOT, "skills/ham-mode/SKILL.md")), true);
    assert.equal(existsSync(join(REPO_ROOT, "skills/squad/SKILL.md")), true);
    assert.equal(existsSync(join(REPO_ROOT, "skills/preflight/SKILL.md")), false);
    assert.equal(existsSync(join(REPO_ROOT, "skills/handoff/SKILL.md")), false);
    assert.equal(existsSync(join(REPO_ROOT, "skills/loop2/SKILL.md")), false);
    assert.equal(existsSync(join(REPO_ROOT, "skills/ulw-dag/SKILL.md")), false);

    const ready = inspectUlwReadiness({ env: process.env, root: REPO_ROOT });
    assert.equal(ready.ok, true);
    assert.equal(ready.hamModeSkillExists, true);
    assert.equal(ready.squadSkillExists, true);
    assert.ok(detectAvailableRunners(process.env));

    // 5. 감사 회귀: runId 경로 탈출 차단, 점 포함 디렉터리 겹침 탐지, claims[].citations 허위 인용 차단, .hstack/rules 변조 적발
    assert.throws(() => siblingWorktreePath(repo, "../../escape", "n1", 1), (e) => e?.code === "ERR_INVALID_ID");
    assert.ok(intersectGlobPatterns("src/auth.v2", "src/auth.v2/login.mjs") !== null, "점 포함 디렉터리 겹침 탐지 필수");
    const badClaimSyn = await runTwoStageLosslessSynthesis({
      repoRoot: repo,
      shards: [{ shardId: "s1", citations: [], claims: [{ claimId: "c1", text: "허위", citations: [{ path: "src/ghost.mjs", startLine: 1, endLine: 1 }] }] }],
    });
    assert.equal(badClaimSyn.ok, false);
    assert.equal(badClaimSyn.code, "ERR_FORGED_CITATION");
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});
