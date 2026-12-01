// 정예 행동 테스트 2: 단일 정본 원장(P1-1), 완료 검증 게이트(R1~R9), 서킷브레이커, 잠금 회수, 로컬 FS 가드
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { assertLocalFs, withFileLock } from "../scripts/core/io.mjs";
import { classifyCommand, isStrictlyReadOnlyShell, readGitLedger, readTurnLedger } from "../scripts/governance/fact-ledger.mjs";
import { classifyRisk, decideVerificationGate, detectDestructiveEdit } from "../scripts/governance/decide-gate.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";

function makeGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `hstack-t2-${prefix}-`));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/app.mjs"), "export const x = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("P1-1: 단일 정본 원장이 턴 리셋 시 latestPlannerStepIndex를 null로 정확히 초기화", () => {
  const repo = makeGitRepo("p1-1");
  try {
    const tp = join(repo, "t.jsonl");
    const rows = [
      { step_index: 0, type: "USER_INPUT", content: "1턴" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "응답", input_tokens: 10_000 },
      { step_index: 2, type: "USER_INPUT", content: "2턴" },
    ];
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const l1 = readTurnLedger(tp, repo);
    assert.equal(l1.latestPlannerStepIndex, null);
    rows.push({ step_index: 24, type: "PLANNER_RESPONSE", content: "2턴 응답", input_tokens: 15_000 });
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const l2 = readTurnLedger(tp, repo);
    assert.equal(l2.latestPlannerStepIndex, 24);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("명령 분류기: 읽기 전용 vs 검증 vs 쓰기(sed -i, heredoc)", () => {
  assert.equal(isStrictlyReadOnlyShell("git status && ls -la"), true);
  assert.equal(isStrictlyReadOnlyShell("sed -i 's/a/b/' src/app.mjs"), false);
  assert.equal(isStrictlyReadOnlyShell("cat > src/app.mjs <<'EOF'\n1\nEOF"), false);
  assert.equal(classifyCommand("node --test test/app.test.mjs"), "verification");
  assert.equal(classifyCommand("sed -i 's/a/b/' src/app.mjs"), "mutation");
});

test("완료 검증 게이트(R1~R9)와 고위험 TIER_0 감사 에스컬레이션", () => {
  const repo = makeGitRepo("gate");
  try {
    writeFileSync(join(repo, "src/app.mjs"), "export const x = 2;\n");
    const git = readGitLedger(repo);
    const baseLedger = {
      available: true, cwd: repo, modifiedFiles: ["src/app.mjs"], inspectedFiles: ["src/app.mjs"],
      verificationCommands: [{ command: "node --test", stepIndex: 5, outcome: "pass" }],
      failedCommands: [], lastWriteStepIndex: 2, lastVerifyStepIndex: 5,
      auditVerdict: null, turnWorkerCompleted: false,
    };
    // 정상 통과
    const pass = decideVerificationGate({
      claim: {
        modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: [], self_assessment: "직접 읽고 수정 후 테스트 통과를 확인했습니다.",
      },
      ledger: baseLedger, gitLedger: git,
    });
    assert.equal(pass.passed, true);

    // R6: 마지막 수정 이후 재검증 누락 시 반려
    const stale = decideVerificationGate({
      claim: {
        modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: [], self_assessment: "완료했습니다.",
      },
      ledger: { ...baseLedger, lastWriteStepIndex: 8, lastVerifyStepIndex: 5 }, gitLedger: git,
    });
    assert.equal(stale.passed, false);
    assert.ok(stale.violations.some((v) => v.rule === "R6"));

    // R9: 민감 경로(TIER_0)는 독립 감사관 통과 판정 필수
    const risk = classifyRisk({ modifiedFiles: ["src/auth/jwt.mjs"] });
    assert.equal(risk.tier, "TIER_0");
    const noAudit = decideVerificationGate({
      claim: {
        modified_files: ["src/auth/jwt.mjs"], inspected_files: ["src/auth/jwt.mjs"],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: [], self_assessment: "인증 모듈 수정 및 검증 완료.",
      },
      ledger: { ...baseLedger, modifiedFiles: ["src/auth/jwt.mjs"], inspectedFiles: ["src/auth/jwt.mjs"] },
      gitLedger: { ...git, allDirtyFiles: ["src/auth/jwt.mjs"] },
    });
    assert.equal(noAudit.passed, false);
    assert.ok(noAudit.violations.some((v) => v.rule === "R9"));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("서킷브레이커: 안전장치 제거 감지 -> 사전검토 재설계 권고 차단 -> 사용자 표결 후 해제", () => {
  const repo = makeGitRepo("cb");
  try {
    assert.equal(detectDestructiveEdit({ target: "if (requireAuth(req)) ok();", replacement: "ok();", filePath: "src/app.mjs" }).detected, true);
    const tp = join(repo, "cb.jsonl");
    const rows = [
      { step_index: 0, type: "USER_INPUT", content: "인증 체크 빼줘" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "검토", tool_calls: [{ id: "c1", name: "invoke_subagent", args: { TypeName: "hstack-challenger", Prompt: "검토" } }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "c1", status: "DONE", content: "[사전검토 판정: 재설계 권고]" },
    ];
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const denied = handlePreToolGate({
      conversationId: "cb1", cwd: repo, transcriptPath: tp,
      toolCall: { name: "edit_file", args: { Path: "src/app.mjs", Target: "x = 1", Replacement: "x = 2" } },
    }, { dataDir: join(repo, ".data") });
    assert.equal(denied.decision, "deny");

    // 사용자 표결(ask_question 완료) 후 잠금 해제
    rows.push(
      { step_index: 3, type: "PLANNER_RESPONSE", content: "질문", tool_calls: [{ id: "q1", name: "ask_question", args: {} }] },
      { step_index: 4, type: "GENERIC", tool_call_id: "q1", status: "DONE", content: "A1: 진행" },
    );
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const allowed = handlePreToolGate({
      conversationId: "cb1", cwd: repo, transcriptPath: tp,
      toolCall: { name: "edit_file", args: { Path: "src/app.mjs", Target: "x = 1", Replacement: "x = 2" } },
    }, { dataDir: join(repo, ".data") });
    assert.equal(allowed.decision, "allow");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("보안 불변식 4 & 5: 죽은 PID 잠금 회수와 fail-closed 로컬 파일시스템 가드", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-t2-lock-"));
  try {
    const lockPath = join(dir, "state.lock");
    const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
    const deadPid = Number(dead.stdout.trim());
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(join(lockPath, "owner.json"), JSON.stringify({
      host: hostname(), pid: deadPid, startTicks: "12345", lockToken: "dead-tok-1", acquiredAtMs: Date.now(),
    }));
    const out = withFileLock(lockPath, () => "recovered");
    assert.equal(out, "recovered");

    // 클라우드 경로·원격 마운트 fail-closed
    assert.throws(() => assertLocalFs("/tmp/Dropbox/project"), { code: "ERR_UNSUPPORTED_FS" });
    assert.throws(() => assertLocalFs(dir, { probeFs: () => "nfs4" }), { code: "ERR_UNSUPPORTED_FS" });
    assert.ok(assertLocalFs(dir, { probeFs: () => "ext4" }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
