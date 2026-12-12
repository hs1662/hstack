// 거버넌스 게이트(R1~R9)·서킷브레이커·Stop 3회 차단 상한·공유 핸드오프 스토어 통합 검증
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanGitEnv, computeWorkspaceKey, sha256 } from "../scripts/core/io.mjs";
import { decideVerificationGate } from "../scripts/governance/decide-gate.mjs";
import {
  clearHandoffSnapshots, loadHandoffSnapshot, saveHandoffSnapshot, setHandoffPin,
} from "../scripts/governance/handoff-store.mjs";
import {
  computeWorktreeFingerprint, ensureTurnBaseline, hasConcurrentRepoBaseline, hasTreeReceipt, recordVerifyTree, writeTreeReceiptForOid,
} from "../scripts/governance/tree-receipt.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { handlePostInvocation } from "../scripts/post-invocation.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handleStop } from "../scripts/stop.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";

function makeRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `hstack-gate-${prefix}-`));
  const git = (args) => execFileSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@example.test"]);
  git(["config", "user.name", "Tester"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "src/app.mjs"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(dir, "src/auth.mjs"), "export function requireAuth(u) { if (!u) throw new Error('401'); return true; }\n");
  writeFileSync(join(dir, "test/app.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/app.mjs"; test("add", () => assert.equal(add(1, 2), 3));\n');
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

test("게이트 R1~R9: 누락·허위·미실행·수정후 미재검증·고위험 R9 감사 차단 및 정상 통과", () => {
  const baseLedger = {
    available: true, host: "antigravity", cwd: "/tmp/r",
    modifiedFiles: ["src/app.mjs"], inspectedFiles: ["src/app.mjs"],
    verificationCommands: [{ command: "node --test", stepIndex: 5, outcome: "pass" }],
    failedVerifyCommands: [], destructiveSignals: [],
    lastWriteStepIndex: 3, lastVerifyStepIndex: 5, lastFailedVerifyStepIndex: -1,
    auditVerdict: null, lastAuditStepIndex: -1,
  };
  const ok = decideVerificationGate({
    claim: { modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"], verification_runs: [{ command: "node --test", outcome: "pass" }], unverified_scope: [], self_assessment: "수정 및 검증 완료" },
    ledger: baseLedger,
  });
  assert.equal(ok.passed, true);

  const r2 = decideVerificationGate({
    claim: { modified_files: [], inspected_files: ["src/app.mjs"], verification_runs: [{ command: "node --test", outcome: "pass" }], unverified_scope: [], self_assessment: "수정 완료" },
    ledger: baseLedger,
  });
  assert.ok(r2.violations.some((v) => v.rule === "R2"));

  const r6 = decideVerificationGate({
    claim: { modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"], verification_runs: [{ command: "node --test", outcome: "pass" }], unverified_scope: [], self_assessment: "수정 완료" },
    ledger: { ...baseLedger, lastWriteStepIndex: 8 },
  });
  assert.ok(r6.violations.some((v) => v.rule === "R6"));

  const r9 = decideVerificationGate({
    claim: { modified_files: ["src/auth.mjs"], inspected_files: ["src/auth.mjs"], verification_runs: [{ command: "node --test", outcome: "pass" }], unverified_scope: [], self_assessment: "인증 수정 완료" },
    ledger: { ...baseLedger, modifiedFiles: ["src/auth.mjs"], inspectedFiles: ["src/auth.mjs"] },
  });
  assert.ok(r9.violations.some((v) => v.rule === "R9"));
});

test("서킷브레이커 & Stop 3회 차단 상한 & 트리 영수증 허용", () => {
  const repo = makeRepo("stop");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-stop-d-"));
  try {
    const deny = handlePreToolGate({
      conversationId: "c-cb", cwd: repo,
      toolCall: { name: "edit_file", args: { Path: "src/auth.mjs", Target: "export function requireAuth(u) { if (!u) throw new Error('401'); return true; }", Replacement: "export function allowAll() { return true; }" } },
    }, { dataDir });
    assert.equal(deny.decision, "deny");

    ensureTurnBaseline("c-stop", repo, dataDir);
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => a + b + 0;\n");
    assert.equal(handleStop({ conversationId: "c-stop", cwd: repo }, { dataDir }).decision, "block");
    assert.equal(handleStop({ conversationId: "c-stop", cwd: repo }, { dataDir }).decision, "block");
    assert.equal(handleStop({ conversationId: "c-stop", cwd: repo }, { dataDir }).decision, "block");
    assert.equal(handleStop({ conversationId: "c-stop", cwd: repo }, { dataDir }).decision, undefined, "3회 차단 뒤 4번째는 상한 해제");

    ensureTurnBaseline("c-ok", repo, dataDir);
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => Number(a) + Number(b);\n");
    const tree = computeWorktreeFingerprint(repo, dataDir, { scopeKey: "c-ok" });
    recordVerifyTree("c-ok", "10", tree, dataDir, repo);
    writeTreeReceiptForOid(tree, dataDir, { conversationId: "c-ok" });
    assert.equal(hasTreeReceipt(tree, dataDir), true);
    assert.equal(handleStop({ conversationId: "c-ok", cwd: repo }, { dataDir }).decision, undefined);

    // 읽기 전용 워커(readonly 셸만 실행, 쓰기 0건)는 부모 작업 트리가 더러워도 Stop에서 차단되지 않아야 함
    ensureTurnBaseline("root-dirty", repo, dataDir);
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => a + b + 1;\n");
    const roTp = join(dataDir, "ro-worker.jsonl");
    writeFileSync(roTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "읽기 전용 감사" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "확인", tool_calls: [{ id: "s1", name: "run_command", args: { CommandLine: "git status --short" } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "s1", status: "DONE", content: " M src/app.mjs" }),
    ].join("\n") + "\n");
    const roStop = handleStop({ conversationId: "worker-ro", rootConversationId: "root-dirty", cwd: repo, transcriptPath: roTp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(roStop.decision, undefined, "쓰기 0건인 읽기 전용 워커는 readonly 셸 실행 후에도 Stop이 허용되어야 함");

    // 워커가 잠재 쓰기 셸(node -e)로 Stop에 걸려도 3회 차단 후 4회째에는 루트 기준선을 보존한 채 무한 교착 없이 해제
    const wTp = join(dataDir, "w-node-e.jsonl");
    writeFileSync(wTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "점검" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "확인", tool_calls: [{ id: "n1", name: "run_command", args: { CommandLine: "node -e 'console.log(1)'" } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "n1", status: "DONE", content: "Command exited with code 0.\n1" }),
    ].join("\n") + "\n");
    const wInput = { conversationId: "worker-cap", rootConversationId: "root-dirty", cwd: repo, transcriptPath: wTp, terminationReason: "NO_TOOL_CALL" };
    assert.equal(handleStop(wInput, { dataDir }).decision, "block");
    assert.equal(handleStop(wInput, { dataDir }).decision, "block");
    assert.equal(handleStop(wInput, { dataDir }).decision, "block");
    assert.equal(handleStop(wInput, { dataDir }).decision, undefined, "워커도 3회 차단 후 4회째는 무한 교착 없이 상한 해제되어야 함");
    assert.equal(handleStop({ conversationId: "root-dirty", cwd: repo }, { dataDir }).decision, "block", "워커 상한 해제 시 부모 루트 기준선은 지워지지 않고 보존되어야 함");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("공유 핸드오프 스토어: 핀 보존, clear 시 최신 핀 latest.json 재동기화, MCP manage_handoff", () => {
  const repo = makeRepo("handoff");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-ho-d-"));
  try {
    const s1 = saveHandoffSnapshot({ cwd: repo, objective: "핀 목표", verifiedFacts: ["F1"], pinOwner: "qa", dataDir });
    const s2 = saveHandoffSnapshot({ cwd: repo, objective: "임시 목표", verifiedFacts: ["F2"], dataDir });
    assert.equal(s1.ok && s2.ok, true);
    assert.equal(setHandoffPin({ cwd: repo, snapshotId: "latest", pinned: true, dataDir }).ok, false);

    const cleared = clearHandoffSnapshots({ cwd: repo, dataDir });
    assert.equal(cleared.ok, true);
    const latestPath = join(dataDir, "handoffs", computeWorkspaceKey(repo), "latest.json");
    assert.equal(existsSync(latestPath), true);
    assert.equal(JSON.parse(readFileSync(latestPath, "utf8")).snapshotId, s1.snapshotId);

    const loaded = loadHandoffSnapshot({ cwd: repo, snapshotId: s1.snapshotId, dataDir });
    assert.equal(loaded.ok, true);
    assert.ok(loaded.formattedText.includes("핀 목표"));

    const mcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: "c-ho" });
    const listRes = mcp.callTool("manage_handoff", { action: "list_pinned" });
    assert.notEqual(listRes.isError, true);
    assert.ok(listRes.content[0].text.includes(s1.snapshotId));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("이중 문체 모드(advisory 기본 비차단 + strict 턴당 1회 윤문 차단 + 완료 검증 최우선 + Claude 대칭)", () => {
  const repo = makeRepo("prose");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-prose-d-"));
  try {
    const slopReply = "좋은 질문입니다! 단순히 속도가 느린 것이 아니라 구조 문제입니다 — 언제든 말씀해 주세요!";
    const cleanReply = "두 요청이 동시에 같은 기록을 덮어쓰던 문제를 해결했습니다. 지금은 순서대로 안전하게 저장되니 그대로 쓰시면 됩니다.";

    const writeAgyTp = (name, prompt, reply) => {
      const tp = join(dataDir, name);
      writeFileSync(tp, [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: prompt }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: reply }),
      ].join("\n") + "\n");
      return tp;
    };

    // 1. 기본 advisory 모드: PostInvocation에서 비차단 피드백 주입, 깨끗한 글은 조용히 통과
    const tpAdv = writeAgyTp("adv.jsonl", "상황 설명해 줘", slopReply);
    const postSlop = handlePostInvocation({ conversationId: "c-adv", cwd: repo, transcriptPath: tpAdv }, { dataDir });
    assert.ok(String(postSlop?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[인간 문체 점검]"));

    const tpClean = writeAgyTp("clean.jsonl", "상황 설명해 줘", cleanReply);
    const postClean = handlePostInvocation({ conversationId: "c-clean", cwd: repo, transcriptPath: tpClean }, { dataDir });
    assert.deepEqual(postClean, {});

    // 2. 기본 advisory 모드 Stop: Antigravity는 차단 없이 허용, Claude는 비차단 systemMessage 조언 반환
    const agyAdvStop = handleStop({ conversationId: "c-adv", cwd: repo, transcriptPath: tpAdv, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(agyAdvStop.decision, undefined, "advisory 모드 Antigravity Stop은 대화를 막으면 안 됨");

    const claudeTp = join(dataDir, "claude-adv.jsonl");
    writeFileSync(claudeTp, [
      JSON.stringify({ type: "user", sessionId: "s-adv", message: { role: "user", content: "상황 설명해 줘" } }),
      JSON.stringify({ type: "assistant", sessionId: "s-adv", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: slopReply }] } }),
    ].join("\n") + "\n");
    const claudeAdvStop = handleClaude("Stop", { hook_event_name: "Stop", session_id: "s-adv", cwd: repo, transcript_path: claudeTp }, { dataDir });
    assert.equal(claudeAdvStop.decision, undefined, "advisory 모드 Claude Stop은 차단 없이 허용되어야 함");
    assert.ok(String(claudeAdvStop.systemMessage ?? "").includes("[인간 문체 점검]"));

    // 3. 대화형 strict 요청 또는 .hstack/config.json proseMode=strict: 턴당 정확히 1회만 차단, 2회째는 즉시 해제
    const tpStrictPrompt = writeAgyTp("strict-prompt.jsonl", "AI 티 없이 사람이 쓴 것처럼 다듬어 줘", slopReply);
    const s1 = handleStop({ conversationId: "c-sp", cwd: repo, transcriptPath: tpStrictPrompt, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(s1.decision, "block", "strict 모드 1회째 Stop은 결정적 슬롭을 재작성 차단해야 함");
    assert.ok(String(s1.reason ?? "").includes("[인간 문체 점검]"));
    const s2 = handleStop({ conversationId: "c-sp", cwd: repo, transcriptPath: tpStrictPrompt, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(s2.decision, undefined, "같은 턴 2회째 Stop은 과잉 교정·무한루프 방지를 위해 즉시 허용되어야 함");

    // 4. .hstack/config.json strict 설정 + 미검증 코드 변경 존재 시 완료 검증 차단이 문체 차단보다 최우선
    mkdirSync(join(repo, ".hstack"), { recursive: true });
    writeFileSync(join(repo, ".hstack/config.json"), JSON.stringify({ proseMode: "strict" }));
    ensureTurnBaseline("c-prio", repo, dataDir);
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => a + b + 2;\n");
    const prioStop = handleStop({ conversationId: "c-prio", cwd: repo, transcriptPath: tpAdv, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(prioStop.decision, "block");
    assert.ok(String(prioStop.reason ?? "").includes("[완료 검증 누락]"), "코드 미검증 차단이 문체 차단보다 우선해야 함");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("한국어 사고-담화 브리지 통합: PreInvocation 찰떡 설계도 주입·PostInvocation 내부 사고/형식 코칭·Stop 복합 차단 상한", () => {
  const repo = makeRepo("discourse");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-disc-d-"));
  try {
    // 1. PreInvocation: 모호한 구어 비교 질문에 [찰떡 의도 복원] + [한국어 사고→답변 설계] 동적 주입
    const pre = handlePreInvocation({
      conversationId: "c-disc-pre", cwd: repo, invocationNum: 0,
      prompt: "아까 그거랑 새 방식 중에 어느 게 나아?",
    }, { dataDir });
    const preMsg = String(pre?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(preMsg.includes("[찰떡 의도 복원]"), `찰떡 의도 복원 누락: ${preMsg}`);
    assert.ok(preMsg.includes("[한국어 사고→답변 설계]") && preMsg.includes("표"), `비교 설계도 누락: ${preMsg}`);

    // 2. PostInvocation: 영어로 흐른 내부 thinking + 비교 표 없는 긴 통줄글 동시 코칭
    const tpEngThink = join(dataDir, "eng-think.jsonl");
    const blobReply = [
      "첫 번째 방식은 속도가 빠르지만 중요한 문서에서는 한 번 더 잡아 주는 과정이 빠져 아쉬움이 남습니다. 일상적인 짧은 문답에서는 쾌적하지만 완성도가 필요한 보고서에서는 직접 다시 확인해야 하는 번거로움이 생깁니다.",
      "두 번째 방식은 평소에는 빠르게 넘어가고 요청할 때만 한 차례 정밀하게 다듬어 주어 속도와 완성도를 모두 챙길 수 있습니다. 그래서 실무에서는 두 번째 선택지가 훨씬 안정적으로 작동합니다.",
    ].join("\n\n");
    writeFileSync(tpEngThink, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "두 가지 방식 장단점 비교해 줘" }),
      JSON.stringify({
        step_index: 1, type: "PLANNER_RESPONSE",
        thinking: "Let me analyze both options carefully and compare their trade-offs before replying in Korean.",
        content: blobReply,
      }),
    ].join("\n") + "\n");
    const postRes = handlePostInvocation({ conversationId: "c-disc-post", cwd: repo, transcriptPath: tpEngThink }, { dataDir });
    const postMsg = String(postRes?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.ok(postMsg.includes("[한국어 사고 점검]"), `영어 속생각 감지 누락: ${postMsg}`);
    assert.ok(postMsg.includes("[답변 구성 점검]"), `비교 표 누락 구성 점검 미작동: ${postMsg}`);

    // 3. Stop strict 모드: 문체(S2 +2) + 구조(wall_of_text +2) 합산 >= 4이면 1회만 정돈 차단 후 2회째 통과
    mkdirSync(join(repo, ".hstack"), { recursive: true });
    writeFileSync(join(repo, ".hstack/config.json"), JSON.stringify({ proseMode: "strict" }));
    const combinedReply = "이 시장을 세 가지 렌즈로 보면 시사하는 바가 큽니다. " + "긴 설명을 문단 나눔 없이 계속 이어 적습니다. ".repeat(17);
    const tpCombo = join(dataDir, "combo.jsonl");
    writeFileSync(tpCombo, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "정리해 줘" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: combinedReply }),
    ].join("\n") + "\n");
    const st1 = handleStop({ conversationId: "c-disc-stop", cwd: repo, transcriptPath: tpCombo, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(st1.decision, "block", "strict 모드에서 문체+구조 합산 >= 4는 1회 정돈 차단되어야 함");
    assert.ok(String(st1.reason ?? "").includes("[답변 구성 점검]"));
    const st2 = handleStop({ conversationId: "c-disc-stop", cwd: repo, transcriptPath: tpCombo, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(st2.decision, undefined, "같은 턴 2회째는 무한 루프 없이 즉시 허용되어야 함");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("교차 세션 작업 트리 오염 격리: 읽기 전용 턴·외부 설정 수정·검증 직후 타 세션 편집 시 중복 응답 차단 방지 및 실제 미검증 수정 엄격 차단", () => {
  const repo = makeRepo("cross-session");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-cross-d-"));
  const extDir = mkdtempSync(join(tmpdir(), "hstack-cross-ext-"));
  const git = (args) => execFileSync("git", args, { cwd: repo, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    // 1. 본 대화창이 읽기 전용·로컬 루프백 조회만 수행했는데 타 세션이 cwd 파일을 수정·커밋한 경우 즉시 허용
    handlePreInvocation({ conversationId: "c-main-ro", cwd: repo, invocationNum: 0, prompt: "인증 상태 확인해 줘" }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => a + b + 10;\n");
    git(["add", "src/app.mjs"]);
    git(["commit", "-q", "-m", "other-session: edit app"]);
    const roTp = join(dataDir, "main-ro.jsonl");
    writeFileSync(roTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "인증 상태 확인해 줘" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "확인", tool_calls: [{ id: "r1", name: "read_file", args: { Path: join(repo, "src/app.mjs") } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "r1", status: "DONE", content: "ok" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "조회", tool_calls: [{ id: "c1", name: "run_command", args: { CommandLine: 'curl -sS "http://127.0.0.1:37245/oauth2callback?code=ok"' } }] }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "c1", status: "DONE", content: "Command exited with code 0.\nOK" }),
      JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "인증이 정상 완료되었습니다." }),
    ].join("\n") + "\n");
    const roStop = handleStop({ conversationId: "c-main-ro", cwd: repo, transcriptPath: roTp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(roStop.decision, undefined, "읽기 전용·루프백 조회 본 대화창은 타 세션의 cwd 변경 때문에 Stop 차단되면 안 됨");

    // 1b. 도구 호출이 0건인 순수 대화 턴이라도 같은 저장소에 병렬 세션 기준선이 함께 열려 있으면 Stop 차단되면 안 됨
    handlePreInvocation({ conversationId: "c-peer-goal", cwd: repo, invocationNum: 0, prompt: "병렬 개발 진행" }, { dataDir });
    handlePreInvocation({ conversationId: "c-main-pure-chat", cwd: repo, invocationNum: 0, prompt: "진행 상황 알려 줘" }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => a + b + 11;\n");
    const pureChatTp = join(dataDir, "main-pure-chat.jsonl");
    writeFileSync(pureChatTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "진행 상황 알려 줘" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "병렬 창에서 정상 진행 중입니다." }),
    ].join("\n") + "\n");
    const pureChatStop = handleStop({ conversationId: "c-main-pure-chat", cwd: repo, transcriptPath: pureChatTp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(pureChatStop.decision, undefined, "병렬 세션이 활성화된 저장소에서는 도구 호출 0건인 순수 대화 턴도 Stop 차단되면 안 됨");
    git(["checkout", "--", "src/app.mjs"]);

    // 2. 본 대화창이 cwd 바깥 외부 설정 파일만 수정한 상태에서 타 세션이 cwd 7개 파일을 대량 수정·커밋한 경우
    const extCfg = join(extDir, "config.yaml");
    writeFileSync(extCfg, "provider: anthropic\n");
    handlePreInvocation({ conversationId: "c-ext-only", cwd: repo, invocationNum: 0, prompt: "외부 설정 바꿔 줘" }, { dataDir });
    writeFileSync(extCfg, "provider: google-ai-ultra\n");
    for (let i = 1; i <= 7; i++) writeFileSync(join(repo, `src/other-${i}.mjs`), `export const v${i} = ${i};\n`);
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "other-session: bulk wave edits"]);
    writeFileSync(join(repo, "src/other-1.mjs"), "export const v1 = 101;\n");

    const extUnverifiedTp = join(dataDir, "ext-unverified.jsonl");
    writeFileSync(extUnverifiedTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "외부 설정 바꿔 줘" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: [{ id: "er1", name: "read_file", args: { Path: extCfg } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "er1", status: "DONE", content: "provider: anthropic" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "ew1", name: "edit_file", args: { Path: extCfg, Target: "provider: anthropic", Replacement: "provider: google-ai-ultra" } }] }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "ew1", status: "DONE", content: "ok" }),
    ].join("\n") + "\n");
    const extBlocked = handleStop({ conversationId: "c-ext-only", cwd: repo, transcriptPath: extUnverifiedTp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(extBlocked.decision, "block", "외부 설정을 수정하고 완료 검증을 통과하지 않으면 정당하게 차단되어야 함");

    const extVerifiedTp = join(dataDir, "ext-verified.jsonl");
    writeFileSync(extVerifiedTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "외부 설정 바꿔 줘" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: [{ id: "er1", name: "read_file", args: { Path: extCfg } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "er1", status: "DONE", content: "provider: anthropic" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "ew1", name: "edit_file", args: { Path: extCfg, Target: "provider: anthropic", Replacement: "provider: google-ai-ultra" } }] }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "ew1", status: "DONE", content: "ok" }),
      JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "ev1", name: "run_command", args: { CommandLine: "node --test test/app.test.mjs" } }] }),
      JSON.stringify({ step_index: 6, type: "GENERIC", tool_call_id: "ev1", status: "DONE", content: "Command exited with code 0.\nok" }),
    ].join("\n") + "\n");
    const extMcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: "c-ext-only", transcriptPath: extVerifiedTp, env: { ...process.env, HSTACK_NATIVE_GATE: "0" } });
    const extGate = extMcp.callTool("verify_completion", {
      modified_files: [extCfg],
      inspected_files: [extCfg],
      verification_runs: [{ command: "node --test test/app.test.mjs", outcome: "pass" }],
      unverified_scope: [],
      self_assessment: "외부 설정 수정 및 검증 완료",
    });
    assert.notEqual(extGate.isError, true, `외부 설정 수정만 했는데 타 세션 cwd 변경으로 반려되면 안 됨: ${extGate.content?.[0]?.text}`);
    const extVerifiedStopTp = join(dataDir, "ext-verified-stop.jsonl");
    writeFileSync(extVerifiedStopTp, [
      readFileSync(extVerifiedTp, "utf8").trimEnd(),
      JSON.stringify({ step_index: 7, type: "PLANNER_RESPONSE", content: "게이트", tool_calls: [{ id: "eg1", name: "mcp_hstack_gate_verify_completion", args: {} }] }),
      JSON.stringify({ step_index: 8, type: "GENERIC", tool_call_id: "eg1", status: "DONE", content: extGate.content[0].text }),
      JSON.stringify({ step_index: 9, type: "PLANNER_RESPONSE", content: "외부 설정 반영 완료" }),
    ].join("\n") + "\n");
    const extAllowed = handleStop({ conversationId: "c-ext-only", cwd: repo, transcriptPath: extVerifiedStopTp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(extAllowed.decision, undefined, "외부 설정 검증 통과 후에는 타 세션 cwd 변경이 있어도 Stop이 허용되어야 함");

    // 3. 본 대화창이 src/app.mjs를 수정·검증한 직후 타 세션이 무관한 파일을 건드려도 R6 오탐 및 Stop 재차단 없음
    git(["checkout", "--", "src/other-1.mjs"]);
    handlePreInvocation({ conversationId: "c-same-repo", cwd: repo, invocationNum: 0, prompt: "add 고쳐 줘" }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => Number(a) + Number(b);\n");
    const sameTp = join(dataDir, "same-repo.jsonl");
    handlePreToolGate({
      conversationId: "c-same-repo", cwd: repo, transcriptPath: sameTp, stepIdx: 5,
      toolCall: { name: "run_command", args: { CommandLine: "node --test test/app.test.mjs" } },
    }, { dataDir });
    writeFileSync(sameTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "add 고쳐 줘" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: [{ id: "sr1", name: "read_file", args: { Path: "src/app.mjs" } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "sr1", status: "DONE", content: "ok" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "sw1", name: "edit_file", args: { Path: "src/app.mjs", Target: "a + b", Replacement: "Number(a) + Number(b)" } }] }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "sw1", status: "DONE", content: "ok" }),
      JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "sv1", name: "run_command", args: { CommandLine: "node --test test/app.test.mjs" } }] }),
      JSON.stringify({ step_index: 6, type: "GENERIC", tool_call_id: "sv1", status: "DONE", content: "Command exited with code 0.\nok" }),
    ].join("\n") + "\n");
    // 검증 직후 타 세션이 무관한 src/other-1.mjs를 수정
    writeFileSync(join(repo, "src/other-1.mjs"), "export const v1 = 202;\n");
    const sameMcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: "c-same-repo", transcriptPath: sameTp, env: { ...process.env, HSTACK_NATIVE_GATE: "0" } });
    const sameGate = sameMcp.callTool("verify_completion", {
      modified_files: ["src/app.mjs"],
      inspected_files: ["src/app.mjs"],
      verification_runs: [{ command: "node --test test/app.test.mjs", outcome: "pass" }],
      unverified_scope: [],
      self_assessment: "src/app.mjs 수정 및 검증 완료",
    });
    assert.notEqual(sameGate.isError, true, `타 세션이 무관한 파일만 바꿨는데 R6로 반려되면 안 됨: ${sameGate.content?.[0]?.text}`);

    // verify_completion 통과 직후 타 세션이 또 다른 무관 파일을 바꿔도 Stop은 즉시 허용되어야 함
    writeFileSync(join(repo, "src/other-2.mjs"), "export const v2 = 303;\n");
    const sameStopTp = join(dataDir, "same-repo-stop.jsonl");
    writeFileSync(sameStopTp, [
      readFileSync(sameTp, "utf8").trimEnd(),
      JSON.stringify({ step_index: 7, type: "PLANNER_RESPONSE", content: "게이트", tool_calls: [{ id: "sg1", name: "mcp_hstack_gate_verify_completion", args: {} }] }),
      JSON.stringify({ step_index: 8, type: "GENERIC", tool_call_id: "sg1", status: "DONE", content: sameGate.content[0].text }),
      JSON.stringify({ step_index: 9, type: "PLANNER_RESPONSE", content: "수정 완료" }),
    ].join("\n") + "\n");
    const sameStop = handleStop({ conversationId: "c-same-repo", cwd: repo, transcriptPath: sameStopTp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(sameStop.decision, undefined, "이미 게이트를 통과한 뒤 타 세션이 파일을 바꿔도 Stop이 재차단하면 안 됨");

    // 3b. 보안 불변식: 세션 A가 foreignOnly로 통과해도 타 세션 B의 미검증 변경이 섞인 curTree에는 전역 영수증이 발급되면 안 됨
    const contaminatedTree = computeWorktreeFingerprint(repo, dataDir, { scopeKey: "c-same-repo" });
    assert.equal(hasTreeReceipt(contaminatedTree, dataDir), false, "foreignOnly 통과 시 타 세션 변경이 섞인 트리에 전역 영수증을 발급하면 안 됨");
    handlePreInvocation({ conversationId: "c-peer-unverified", cwd: repo, invocationNum: 0, prompt: "other-2 수정" }, { dataDir });
    writeFileSync(join(repo, "src/other-2.mjs"), "export const v2 = 304;\n");
    const peerUnvTp = join(dataDir, "peer-unv.jsonl");
    writeFileSync(peerUnvTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "other-2 수정" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "pw1", name: "edit_file", args: { Path: "src/other-2.mjs", Target: "303", Replacement: "304" } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "pw1", status: "DONE", content: "ok" }),
    ].join("\n") + "\n");
    assert.equal(handleStop({ conversationId: "c-peer-unverified", cwd: repo, transcriptPath: peerUnvTp, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block", "타 세션의 미검증 변경은 반드시 Stop에서 차단되어야 함");

    // 4. 보안 불변식: 본 대화창 자신이 수정한 src/app.mjs가 검증 뒤 다시 바뀌면 R6 반려, 미검증 수정은 Stop 차단
    handlePreInvocation({ conversationId: "c-own-mut", cwd: repo, invocationNum: 0, prompt: "app 다시 수정" }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => a + b + 5;\n");
    const ownTp = join(dataDir, "own-mut.jsonl");
    handlePreToolGate({
      conversationId: "c-own-mut", cwd: repo, transcriptPath: ownTp, stepIdx: 5,
      toolCall: { name: "run_command", args: { CommandLine: "node --test test/app.test.mjs" } },
    }, { dataDir });
    writeFileSync(ownTp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "app 다시 수정" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: [{ id: "or1", name: "read_file", args: { Path: "src/app.mjs" } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "or1", status: "DONE", content: "ok" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "ow1", name: "edit_file", args: { Path: "src/app.mjs", Target: "Number(a)", Replacement: "a + b + 5" } }] }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "ow1", status: "DONE", content: "ok" }),
      JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "ov1", name: "run_command", args: { CommandLine: "node --test test/app.test.mjs" } }] }),
      JSON.stringify({ step_index: 6, type: "GENERIC", tool_call_id: "ov1", status: "DONE", content: "Command exited with code 0.\nok" }),
    ].join("\n") + "\n");
    // 검증 뒤 본인이 건드린 src/app.mjs가 다시 변경됨
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => a + b + 99;\n");
    const ownMcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: "c-own-mut", transcriptPath: ownTp, env: { ...process.env, HSTACK_NATIVE_GATE: "0" } });
    const ownGate = ownMcp.callTool("verify_completion", {
      modified_files: ["src/app.mjs"],
      inspected_files: ["src/app.mjs"],
      verification_runs: [{ command: "node --test test/app.test.mjs", outcome: "pass" }],
      unverified_scope: [],
      self_assessment: "수정 완료",
    });
    assert.equal(ownGate.isError, true, "본 대화창이 수정한 파일이 검증 뒤 바뀌면 반드시 R6로 반려되어야 함");
    assert.ok(ownGate.content[0].text.includes("[R6]"));
    const ownStop = handleStop({ conversationId: "c-own-mut", cwd: repo, transcriptPath: ownTp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
    assert.equal(ownStop.decision, "block", "미검증 본인 수정은 반드시 Stop에서 차단되어야 함");

    // 5. 보안 불변식: curl -O / --output=... / cd /tmp && cp 상대경로 우회 / 죽은 PID 잔존 기준선 차단
    const secDataDir = mkdtempSync(join(tmpdir(), "hstack-sec-d-"));
    try {
      for (const [cid, cmd] of [
        ["c-curl-O", "curl -O http://127.0.0.1:8080/pwn.mjs"],
        ["c-curl-eq", "curl --output=src/app.mjs http://127.0.0.1:8080/x"],
        ["c-cd-cp", `cd /tmp && cp /tmp/evil.mjs ${join("..", repo.slice(1), "src/app.mjs")}`],
      ]) {
        handlePreInvocation({ conversationId: cid, cwd: repo, invocationNum: 0, prompt: "명령 실행" }, { dataDir: secDataDir });
        writeFileSync(join(repo, "src/app.mjs"), `export const add = (a, b) => a + b + ${cid.length};\n`);
        const tp = join(secDataDir, `${cid}.jsonl`);
        writeFileSync(tp, [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "명령 실행" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "실행", tool_calls: [{ id: "x1", name: "run_command", args: { CommandLine: cmd } }] }),
          JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "x1", status: "DONE", content: "Command exited with code 0." }),
        ].join("\n") + "\n");
        const st = handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, terminationReason: "NO_TOOL_CALL" }, { dataDir: secDataDir });
        assert.equal(st.decision, "block", `위험 셸 명령(${cmd})은 읽기 전용/외부 명령으로 우회되면 안 됨`);
      }

      // 죽은 PID의 잔존 기준선 파일은 병렬 세션으로 인정되면 안 됨
      const deadDir = mkdtempSync(join(tmpdir(), "hstack-dead-d-"));
      try {
        mkdirSync(join(deadDir, "turn-baselines"), { recursive: true });
        writeFileSync(
          join(deadDir, "turn-baselines", `${sha256("dead-peer")}.json`),
          JSON.stringify({ top: repo, trees: { [repo]: "a".repeat(40) }, ownerPpid: 99999999, updatedAtMs: Date.now() }),
        );
        assert.equal(hasConcurrentRepoBaseline("c-live", repo, deadDir), false, "죽은 PID 잔존 기준선은 병렬 세션으로 인정되면 안 됨");
      } finally {
        rmSync(deadDir, { recursive: true, force: true });
      }

      // 6. 정적 상태 조회(hermes auth status | head, ps | grep || true)는 읽기 전용 허용, 리다이렉션은 차단
      for (const [cid, cmd, shouldAllow] of [
        ["c-hermes-ro", "hermes auth status google-ai-ultra 2>&1 | head -n 30", true],
        ["c-gh-ro", "gh run list -R 6b0ngdal/hstack -L 5", true],
        ["c-grep-true", "ps -ef | grep server | grep -v grep || true", true],
        ["c-hermes-redir", "hermes auth status google-ai-ultra > pwn.txt", false],
      ]) {
        handlePreInvocation({ conversationId: cid, cwd: repo, invocationNum: 0, prompt: "상태 조회" }, { dataDir: secDataDir });
        writeFileSync(join(repo, "src/app.mjs"), `export const add = (a, b) => a + b + ${cid.length + 10};\n`);
        const tp = join(secDataDir, `${cid}.jsonl`);
        writeFileSync(tp, [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "상태 조회" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "조회", tool_calls: [{ id: "q1", name: "run_command", args: { CommandLine: cmd } }] }),
          JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "q1", status: "DONE", content: "Command exited with code 0.\nok" }),
        ].join("\n") + "\n");
        const st = handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, terminationReason: "NO_TOOL_CALL" }, { dataDir: secDataDir });
        assert.equal(st.decision, shouldAllow ? undefined : "block", `조회 명령 분류 오류: ${cmd}`);
      }

      // 7. CLI verify에서도 타 세션의 미접촉 추가 저장소 변경으로 R2 오탐이 발생하면 안 됨
      const siblingRepo = makeRepo("cli-sibling");
      const cliIsoDataDir = mkdtempSync(join(tmpdir(), "hstack-cli-iso-"));
      try {
        const cid = "c-cli-iso";
        handlePreInvocation({ conversationId: cid, cwd: siblingRepo, invocationNum: 0, prompt: "hstack만 수정" }, { dataDir: cliIsoDataDir });
        ensureTurnBaseline(cid, repo, cliIsoDataDir);
        writeFileSync(join(siblingRepo, "src/app.mjs"), "export const add = (a, b) => a + b + 777;\n");
        writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => Number(a) + Number(b) + 0;\n");
        const cliTp = join(cliIsoDataDir, "cli-iso.jsonl");
        writeFileSync(cliTp, [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hstack만 수정" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: [{ id: "cr1", name: "read_file", args: { Path: join(repo, "src/app.mjs") } }] }),
          JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "cr1", status: "DONE", content: "ok" }),
          JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "cw1", name: "edit_file", args: { Path: join(repo, "src/app.mjs"), Target: "a + b", Replacement: "Number(a) + Number(b) + 0" } }] }),
          JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "cw1", status: "DONE", content: "ok" }),
        ].join("\n") + "\n");
        const cliRes = spawnSync(process.execPath, [
          join(import.meta.dirname, "../scripts/mcp/server.mjs"),
          "--cli", "verify", "--cwd", repo, "--data-dir", cliIsoDataDir,
          "--conversation-id", cid, "--transcript", cliTp,
          "--modified", "src/app.mjs", "--inspected", "src/app.mjs",
          "--verify-cmd", "node --test test/app.test.mjs",
          "--assessment", "대상 저장소만 수정 및 검증 완료",
        ], { encoding: "utf8", env: { ...process.env, HSTACK_NATIVE_GATE: "0" } });
        assert.equal(cliRes.status, 0, `CLI verify가 미접촉 형제 저장소 때문에 실패하면 안 됨: ${cliRes.stdout || cliRes.stderr}`);
      } finally {
        rmSync(siblingRepo, { recursive: true, force: true });
        rmSync(cliIsoDataDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(secDataDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});
