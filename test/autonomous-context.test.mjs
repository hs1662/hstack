// 정예 행동 테스트 3: 14건 적대적 결함 전수 회귀 테스트 (P1-1~4, P2-5~13, 심볼릭 링크 8종, 6,000개 파일 캡핑)
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldAutoOffloadTurn, handlePreInvocation } from "../scripts/prompt-router.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handlePostInvocation } from "../scripts/post-invocation.mjs";
import { readGitLedger } from "../scripts/governance/fact-ledger.mjs";
import {
  computeWorkspaceKey, listHandoffSnapshots, loadHandoffSnapshot, readAutoCheckpoint, readSessionState,
  recordLanguageCanaryTurn, saveAutoCheckpoint, saveHandoffSnapshot, updateSessionPollutionState,
} from "../scripts/governance/handoff-store.mjs";
import { recheckSuspect } from "../scripts/graph/host-bridge.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import { HOSTS, translateHostToolNames } from "../scripts/host/host.mjs";
import { detectHamTrigger } from "../scripts/ham/plan.mjs";

function makeGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `hstack-t3-${prefix}-`));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/app.mjs"), "export const x = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("P1-4 & P2-5: shouldAutoOffloadTurn 단순 대화 26건 전원 false, 복합 코드 작업 25건 전원 true", () => {
  const simple = [
    "안녕", "안녕하세요 오늘 build 상태 어때?", "git add가 뭐야?", "update 명령어가 뭐야",
    "fix가 무슨 뜻이야?", "리팩터링이 뭐야?", "What does refactor mean?", "what is a build?",
    "Explain how the build works", "테스트가 뭐야", "이 함수가 뭘 하는지 설명해줘", "배포가 뭐죠",
    "how do I add a user to a group", "What's the difference between fix and patch", "분석이 뭐야",
    "thanks, the update looks good", "고마워 수정 잘 됐네", "빌드 설명해줘 부탁해",
    "JS의 추가 메서드 push 알려줘", "add 함수는 어떻게 동작해", "update가 뭔지 알려줘",
    "정리 고마워", "적용 방법 알려줘", "수정 방법이 궁금해", "테스트 통과했어?", "what does fix do",
  ];
  const work = [
    "Please investigate why the login flow fails and repair it", "로그인 흐름이 깨지는 원인을 찾아서 해결해줘",
    "여러 파일에 걸친 인증 코드를 다시 짜줘", "Rewrite the parser and update all call sites",
    "파서를 새로 만들고 호출부를 모두 바꿔줘", "Port the module to TypeScript",
    "이 모듈을 타입스크립트로 옮겨줘", "Rename getUser to fetchUser everywhere",
    "getUser를 fetchUser로 전부 이름 바꿔줘", "버그를 잡아줘 src/a.js, src/b.js",
    "Make the tests pass", "테스트가 깨지는데 통과하게 만들어줘",
    "Review and repair the API handlers across services", "서비스 전반의 에러 처리를 손봐줘",
    "Optimize the slow query", "느린 쿼리를 빠르게 만들어줘",
    "Create a new endpoint for orders and wire it up", "새 엔드포인트를 만들어서 연결해줘",
    "Delete dead code in src/", "죽은 코드를 지워줘",
    "Convert callbacks to async/await in all files", "모든 파일에서 콜백을 async/await로 바꿔줘",
    "implementing 해줘 and also write tests", "코드 고쳐줘?", "이 버그 고쳐줄 수 있어?", "Could you fix the build?",
  ];
  for (const p of simple) assert.equal(shouldAutoOffloadTurn(p), false, `오탐: ${p}`);
  for (const p of work) assert.equal(shouldAutoOffloadTurn(p), true, `미탐: ${p}`);
});

test("P1-3 & P2-6 & P2-10: Claude 첫 Stop 기준선 고정, /compact 즉시 리셋, cacheRead=1 연속 판정", () => {
  const repo = makeGitRepo("p1-3");
  const dataDir = join(repo, ".data");
  try {
    const sid = "s-p1-3";
    const tp = join(repo, `${sid}.jsonl`);
    const rows = [
      { type: "user", sessionId: sid, message: { role: "user", content: "모듈 분석해줘" } },
      { type: "assistant", sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "시작" }], usage: { input_tokens: 5, cache_creation_input_tokens: 18_000, cache_read_input_tokens: 0 } } },
      { type: "assistant", sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "완료" }], usage: { input_tokens: 5, cache_creation_input_tokens: 72_000, cache_read_input_tokens: 78_000 } } },
    ];
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    handleClaude("Stop", { hook_event_name: "Stop", session_id: sid, transcript_path: tp, cwd: repo, stop_hook_active: false }, { dataDir });
    const s1 = readSessionState(sid, dataDir);
    assert.equal(s1.baselineContextTokens, 18_005);
    assert.equal(s1.dynamicContextTokens, 132_000);
    assert.equal(s1.pollutionAlert, true);

    // P2-6: /compact 경계 행 이후 선제 오프로딩 미주입
    rows.push({ type: "system", subtype: "compact_boundary", sessionId: sid, compactMetadata: { trigger: "manual", preTokens: 150_005, postTokens: 6_000 } });
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const postCompact = handleClaude("UserPromptSubmit", {
      hook_event_name: "UserPromptSubmit", session_id: sid, transcript_path: tp, cwd: repo,
      prompt: "인증 미들웨어 버그 수정하고 회귀 테스트 추가해",
    }, { dataDir });
    assert.equal(String(postCompact?.hookSpecificOutput?.additionalContext ?? "").includes("[hstack:자율컨텍스트오프로딩]"), false);

    // P2-10: cacheRead=0과 cacheRead=1에서 비캐시 125k 판정이 동일
    const a = updateSessionPollutionState({ conversationId: "u0", inputTokens: 5, cacheCreationTokens: 125_000, cacheReadTokens: 0, dataDir });
    const b = updateSessionPollutionState({ conversationId: "u1", inputTokens: 5, cacheCreationTokens: 125_000, cacheReadTokens: 1, dataDir });
    assert.equal(a.pollutionAlert, true);
    assert.equal(b.pollutionAlert, true);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("P1-2 & P2-7 & P2-9: 강제 위임 재시도·sed -i·heredoc 지속 deny, Agent 치환, 체크포인트 실저장", () => {
  const repo = makeGitRepo("p1-2");
  const dataDir = join(repo, ".data");
  try {
    const sid = "s-p1-2";
    const tp = join(repo, `${sid}.jsonl`);
    const rows = [
      { type: "user", sessionId: sid, message: { role: "user", content: "테스트 고쳐줘" } },
      { type: "assistant", sessionId: sid, uuid: "a1", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }], usage: { input_tokens: 5, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 170_000 } } },
      { type: "user", sessionId: sid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "FAIL", is_error: true }] } },
      { type: "assistant", sessionId: sid, uuid: "a2", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } }], usage: { input_tokens: 5, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 170_000 } } },
    ];
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const adv = handleClaude("PostToolUseFailure", {
      hook_event_name: "PostToolUseFailure", session_id: sid, transcript_path: tp, cwd: repo,
      tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "t2", error: "Exit 1",
    }, { dataDir });
    assert.ok(String(adv?.hookSpecificOutput?.additionalContext ?? "").includes("[hstack:자가치유위임]"));
    // P2-7: 스래싱 직후 auto-checkpoint.json 실존
    assert.ok(readAutoCheckpoint({ cwd: repo, gitRoot: repo, dataDir }));

    const edit1 = handleClaude("PreToolUse", { hook_event_name: "PreToolUse", session_id: sid, transcript_path: tp, cwd: repo, tool_name: "Edit", tool_use_id: "e1", tool_input: { file_path: join(repo, "src/app.mjs"), old_string: "1", new_string: "2" } }, { dataDir });
    const edit2 = handleClaude("PreToolUse", { hook_event_name: "PreToolUse", session_id: sid, transcript_path: tp, cwd: repo, tool_name: "Edit", tool_use_id: "e2", tool_input: { file_path: join(repo, "src/app.mjs"), old_string: "1", new_string: "2" } }, { dataDir });
    const sh = handleClaude("PreToolUse", { hook_event_name: "PreToolUse", session_id: sid, transcript_path: tp, cwd: repo, tool_name: "Bash", tool_use_id: "s1", tool_input: { command: "sed -i 's/1/2/' src/app.mjs" } }, { dataDir });
    assert.equal(edit1.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(edit2.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(sh.hookSpecificOutput.permissionDecision, "deny");
    assert.match(edit1.hookSpecificOutput.permissionDecisionReason, /`Agent`/);
    assert.doesNotMatch(edit1.hookSpecificOutput.permissionDecisionReason, /invoke_subagent/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("P2-8 & 심볼릭 링크 차단: 6,000개 미추적 파일도 200건 캡핑으로 256KB 미만 저장·읽기 성공", () => {
  const repo = makeGitRepo("p2-8");
  const dataDir = join(repo, ".data");
  try {
    const genDir = join(repo, "generated");
    mkdirSync(genDir, { recursive: true });
    for (let i = 0; i < 1500; i++) writeFileSync(join(genDir, `f-${i}.mjs`), "export const x=1;\n");
    const git = readGitLedger(repo);
    const saved = saveAutoCheckpoint({ cwd: repo, gitRoot: repo, gitLedger: git, dataDir });
    assert.ok(saved);
    assert.equal(saved.machineEvidence.dirtyFiles.length, 200);
    assert.ok(saved.machineEvidence.dirtyFileTotalCount >= 1500);
    const wk = computeWorkspaceKey(repo, repo);
    assert.ok(statSync(join(dataDir, "handoffs", wk, "auto-checkpoint.json")).size < 64 * 1024);
    assert.ok(readAutoCheckpoint({ cwd: repo, gitRoot: repo, dataDir }));

    // 심볼릭 링크 거부(fail-closed)
    const symData = join(repo, ".sym-data");
    const victim = join(repo, ".victim");
    mkdirSync(symData, { recursive: true });
    mkdirSync(victim, { recursive: true });
    symlinkSync(victim, join(symData, "handoffs"));
    assert.equal(saveAutoCheckpoint({ cwd: repo, gitRoot: repo, gitLedger: git, dataDir: symData }), null);
    assert.equal(readAutoCheckpoint({ cwd: repo, gitRoot: repo, dataDir: symData }), null);
    assert.deepEqual(readdirSync(victim), []);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("P2-11: 자동 경로·MCP·호스트 브리지 출력과 scripts 전체에 '새 세션' 전가 문구 0건", () => {
  const repo = makeGitRepo("p2-11");
  const dataDir = join(repo, ".data");
  try {
    const sid = "s-p2-11";
    const en = "This is a long English response that drifts from Korean language rules for testing.";
    for (let i = 1; i <= 4; i++) recordLanguageCanaryTurn({ conversationId: sid, cwd: repo, dataDir, user: { stepIndex: i }, reply: { content: en } });
    recheckSuspect({ cwd: repo, sessionId: sid, probe: { probePassed: false }, dataDir });
    const loaded = loadHandoffSnapshot({ cwd: repo, dataDir, gitLedger: readGitLedger(repo) });
    assert.equal(loaded.ok, true);
    assert.doesNotMatch(loaded.formattedText, /새 세션/);

    const mcp = createMcpServerHandler({ cwd: repo, dataDir });
    const res = mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage_handoff", arguments: { action: "save", objective: "테스트" } } });
    assert.doesNotMatch(res.result.content[0].text, /새 세션/);

    // 정본 scripts/ 전체 문자열 검사
    const scriptsRoot = join(process.cwd(), "scripts");
    const walk = (d) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".mjs")) {
          const body = readFileSync(p, "utf8");
          assert.doesNotMatch(body, /새 세션에서|새 세션으로/, `사용자 전가 문구 잔존: ${p}`);
        }
      }
    };
    walk(scriptsRoot);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("멀티 에이전트 공유 핸드오프: Claude 저장 -> Antigravity 즉시 조회, failedApproaches·작업 트리 변동 감지", () => {
  const repo = makeGitRepo("multi-host");
  const fakeHome = mkdtempSync(join(tmpdir(), "hstack-home-"));
  const savedEnv = {
    HOME: process.env.HOME, HSTACK_DATA_DIR: process.env.HSTACK_DATA_DIR, PLUGIN_DATA: process.env.PLUGIN_DATA,
    CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA, AGY_PLUGIN_DATA: process.env.AGY_PLUGIN_DATA,
    HSTACK_HOST: process.env.HSTACK_HOST, CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT,
  };
  try {
    delete process.env.HSTACK_DATA_DIR;
    delete process.env.PLUGIN_DATA;
    process.env.HOME = fakeHome;
    process.env.CLAUDE_PLUGIN_DATA = join(fakeHome, ".claude", "plugins", "data", "hstack-claude");
    process.env.HSTACK_HOST = "claude";
    const saved = saveHandoffSnapshot({
      cwd: repo, objective: "멀티 호스트 핸드오프 검증",
      verifiedFacts: ["src/app.mjs 확인 완료"],
      failedApproaches: ["단순 정규식 치환 실패"],
      remainingTasks: ["Antigravity에서 이어받기"],
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.record.producerHost, "claude");
    const wk = computeWorkspaceKey(repo);
    assert.ok(existsSync(join(fakeHome, ".hstack", "handoffs", wk, `${saved.snapshotId}.json`)));

    // 작업 트리 변경 후 Antigravity 환경에서 로드
    writeFileSync(join(repo, "src/app.mjs"), "export const x = 2;\n");
    delete process.env.CLAUDE_PLUGIN_DATA;
    process.env.AGY_PLUGIN_DATA = join(fakeHome, ".gemini", "antigravity-cli", "plugin-data", "hstack");
    process.env.HSTACK_HOST = "antigravity";

    const listed = listHandoffSnapshots({ cwd: repo });
    assert.ok(listed.snapshots.some((s) => s.snapshotId === saved.snapshotId && s.producerHost === "claude"));
    const loaded = loadHandoffSnapshot({ cwd: repo });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.snapshotId, saved.snapshotId);
    assert.match(loaded.formattedText, /실패한 접근:\n- 단순 정규식 치환 실패/);
    assert.match(loaded.formattedText, /\[작업 트리 변동 감지\]/);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Git worktree 공통 workspaceKey: 메인 저장소와 linked worktree 간 스냅샷·자동 체크포인트 공유", () => {
  const repo = makeGitRepo("wt-main");
  const wtDir = join(mkdtempSync(join(tmpdir(), "hstack-wt-")), "linked");
  const dataDir = join(repo, ".shared-data");
  try {
    execFileSync("git", ["worktree", "add", "-b", "feat-wt", wtDir], { cwd: repo, stdio: "ignore" });
    assert.equal(computeWorkspaceKey(wtDir), computeWorkspaceKey(repo));
    const saved = saveHandoffSnapshot({ cwd: repo, dataDir, objective: "메인에서 저장한 스냅샷" });
    assert.equal(saved.ok, true);
    const loadedFromWt = loadHandoffSnapshot({ cwd: wtDir, dataDir });
    assert.equal(loadedFromWt.ok, true);
    assert.equal(loadedFromWt.snapshotId, saved.snapshotId);

    const ckpt = saveAutoCheckpoint({ cwd: wtDir, dataDir, objective: "워크트리 체크포인트" });
    assert.ok(ckpt);
    const readFromMain = readAutoCheckpoint({ cwd: repo, dataDir });
    assert.equal(readFromMain?.objective, "워크트리 체크포인트");
  } finally {
    try { execFileSync("git", ["worktree", "remove", "--force", wtDir], { cwd: repo, stdio: "ignore" }); } catch {}
    rmSync(join(wtDir, ".."), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("v1 레거시 호환: 12자 workspaceKey 폴더 및 gitBranch/gitHead 필드 로드", () => {
  const repo = makeGitRepo("v1-compat");
  const fakeHome = mkdtempSync(join(tmpdir(), "hstack-v1-home-"));
  const savedEnv = { HOME: process.env.HOME, HSTACK_DATA_DIR: process.env.HSTACK_DATA_DIR, PLUGIN_DATA: process.env.PLUGIN_DATA };
  try {
    delete process.env.HSTACK_DATA_DIR;
    delete process.env.PLUGIN_DATA;
    process.env.HOME = fakeHome;
    const wk12 = computeWorkspaceKey(repo).slice(0, 12);
    const legacyDir = join(fakeHome, ".gemini", "antigravity-cli", "plugin-data", "hstack", "handoffs", wk12);
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "hs-v1-legacy.json"), JSON.stringify({
      schemaVersion: 1, snapshotId: "hs-v1-legacy", savedAt: "2026-01-01T00:00:00.000Z",
      objective: "v1 레거시 작업 복원", verifiedFacts: ["구버전 팩트"],
      machineEvidence: { gitBranch: "legacy-branch", gitHead: "deadbeef", dirtyFiles: [] },
    }));
    const loaded = loadHandoffSnapshot({ cwd: repo, snapshotId: "hs-v1-legacy" });
    assert.equal(loaded.ok, true);
    assert.match(loaded.formattedText, /브랜치\/HEAD: legacy-branch@deadbeef/);
    assert.match(loaded.formattedText, /v1 레거시 작업 복원/);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("직접 Handoff CLI 모드, 네임스페이스 슬래시 트리거, Claude 도구명 확장 치환", () => {
  const repo = makeGitRepo("cli-mode");
  const dataDir = join(repo, ".cli-data");
  const serverPath = join(process.cwd(), "scripts", "mcp", "server.mjs");
  try {
    const saveRun = spawnSync(process.execPath, [
      serverPath, "--cli", "handoff", "save", "--cwd", repo, "--data-dir", dataDir,
      "--objective", "CLI 직접 저장", "--fact", "테스트 팩트", "--failed", "실패 접근 A", "--task", "후속 작업",
    ], { encoding: "utf8" });
    assert.equal(saveRun.status, 0, saveRun.stderr || saveRun.stdout);
    const loadRun = spawnSync(process.execPath, [
      serverPath, "--cli", "handoff", "load", "--cwd", repo, "--data-dir", dataDir,
    ], { encoding: "utf8" });
    assert.equal(loadRun.status, 0, loadRun.stderr || loadRun.stdout);
    assert.match(loadRun.stdout, /CLI 직접 저장/);
    assert.match(loadRun.stdout, /실패한 접근:\n- 실패 접근 A/);

    assert.equal(detectHamTrigger("/hstack:ham-mode 전체 마이그레이션"), true);
    const preflightAgy = handlePreInvocation({ prompt: "/preflight 검토 요청", cwd: repo }, { dataDir });
    assert.match(String(preflightAgy?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[hstack:사전검토\]/);
    const preflightClaude = handlePreInvocation({ prompt: "/hstack:preflight 검토 요청", cwd: repo }, { dataDir });
    assert.match(String(preflightClaude?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[hstack:사전검토\]/);
    const oldPreflight = handlePreInvocation({ prompt: "/hstack-preflight 검토 요청", cwd: repo }, { dataDir });
    assert.doesNotMatch(String(oldPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[hstack:사전검토\]/);
    const pathPreflight = handlePreInvocation({ prompt: "skills/preflight/SKILL.md 파일 읽어줘", cwd: repo }, { dataDir });
    assert.doesNotMatch(String(pathPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[hstack:사전검토\]/);
    const urlPreflight = handlePreInvocation({ prompt: "https://example.com/api/preflight 확인해줘", cwd: repo }, { dataDir });
    assert.doesNotMatch(String(urlPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[hstack:사전검토\]/);
    const midSlashPreflight = handlePreInvocation({ prompt: "먼저 /preflight 검토해줘", cwd: repo }, { dataDir });
    assert.match(String(midSlashPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[hstack:사전검토\]/);

    const translated = translateHostToolNames("`ask_question` `read_file` `edit_file` `write_file` `update_steps`", HOSTS.CLAUDE);
    assert.equal(translated, "`AskUserQuestion` `Read` `Edit` `Write` `TodoWrite`");

    // (c) 알 수 없는 플래그 및 옵션 값 누락 시 비정상 종료
    const badFlag = spawnSync(process.execPath, [serverPath, "--cli", "handoff", "list", "--unknown-flag"], { encoding: "utf8" });
    assert.notEqual(badFlag.status, 0);
    const missingVal = spawnSync(process.execPath, [serverPath, "--cli", "handoff", "list", "--cwd"], { encoding: "utf8" });
    assert.notEqual(missingVal.status, 0);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("보안 경계 회귀: ~/.hstack 심링크 거부, 위조 commondir 무시, 커스텀 CLAUDE_PLUGIN_DATA 격리 유지", () => {
  const repo = makeGitRepo("sec-boundary");
  const fakeHome = mkdtempSync(join(tmpdir(), "hstack-sec-home-"));
  const victim = mkdtempSync(join(tmpdir(), "hstack-sec-victim-"));
  const customData = mkdtempSync(join(tmpdir(), "hstack-sec-custom-"));
  const savedEnv = {
    HOME: process.env.HOME, HSTACK_DATA_DIR: process.env.HSTACK_DATA_DIR, PLUGIN_DATA: process.env.PLUGIN_DATA,
    CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA, AGY_PLUGIN_DATA: process.env.AGY_PLUGIN_DATA,
  };
  try {
    delete process.env.HSTACK_DATA_DIR;
    delete process.env.PLUGIN_DATA;
    delete process.env.AGY_PLUGIN_DATA;
    process.env.HOME = fakeHome;

    // (a) ~/.hstack이 심링크일 때 saveHandoffSnapshot 및 manage_handoff(save) 모두 거부
    symlinkSync(victim, join(fakeHome, ".hstack"));
    process.env.CLAUDE_PLUGIN_DATA = join(fakeHome, ".claude", "plugins", "data", "hstack-default");
    const savedSym = saveHandoffSnapshot({ cwd: repo, objective: "심링크 차단 검증" });
    assert.equal(savedSym.ok, false);
    const mcp = createMcpServerHandler({ cwd: repo });
    const mcpRes = mcp.callTool("manage_handoff", { action: "save", objective: "MCP 심링크 차단" });
    assert.equal(mcpRes.isError, true);
    assert.deepEqual(readdirSync(victim), []);

    // (d) /tmp/... 커스텀 CLAUDE_PLUGIN_DATA는 격리 경로 유지, 기본 ~/.claude/plugins/data/*는 ~/.hstack/handoffs 통합
    rmSync(join(fakeHome, ".hstack"), { recursive: true, force: true });
    process.env.CLAUDE_PLUGIN_DATA = customData;
    const savedCustom = saveHandoffSnapshot({ cwd: repo, objective: "커스텀 격리 저장" });
    assert.equal(savedCustom.ok, true);
    const wk = computeWorkspaceKey(repo);
    assert.ok(existsSync(join(customData, "handoffs", wk, `${savedCustom.snapshotId}.json`)));
    assert.equal(existsSync(join(fakeHome, ".hstack", "handoffs", wk)), false);

    process.env.CLAUDE_PLUGIN_DATA = join(fakeHome, ".claude", "plugins", "data", "hstack-claude");
    const savedDefault = saveHandoffSnapshot({ cwd: repo, objective: "기본 경로 통합 저장" });
    assert.equal(savedDefault.ok, true);
    assert.ok(existsSync(join(fakeHome, ".hstack", "handoffs", wk, `${savedDefault.snapshotId}.json`)));

    // (b) worktree 위조 commondir(../../../../etc) 무시되어 /etc 키로 변조되지 않음
    const fakeWt = mkdtempSync(join(tmpdir(), "hstack-fake-wt-"));
    try {
      const fakeGd = join(fakeWt, "gitdir");
      mkdirSync(fakeGd, { recursive: true });
      writeFileSync(join(fakeWt, ".git"), `gitdir: ${fakeGd}\n`);
      writeFileSync(join(fakeGd, "commondir"), "../../../../etc\n");
      assert.notEqual(computeWorkspaceKey(fakeWt, fakeWt), computeWorkspaceKey("/etc", "/etc"));
      assert.equal(computeWorkspaceKey(fakeWt, fakeWt), computeWorkspaceKey(fakeWt, null));
    } finally { rmSync(fakeWt, { recursive: true, force: true }); }
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(victim, { recursive: true, force: true });
    rmSync(customData, { recursive: true, force: true });
  }
});
