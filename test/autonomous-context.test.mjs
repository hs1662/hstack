// 행동 테스트 3: 공유 핸드오프, 심볼릭 링크 차단, 대량 파일 캡핑, CLI·트리거 회귀 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { readGitLedger } from "../scripts/governance/fact-ledger.mjs";
import {
  computeWorkspaceKey, listHandoffSnapshots, loadHandoffSnapshot, saveHandoffSnapshot,
} from "../scripts/governance/handoff-store.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import { HOSTS, translateHostToolNames } from "../scripts/host/host.mjs";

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

test("대량 파일 캡핑 및 심볼릭 링크 차단: 1,500개 미추적 파일도 200건 캡핑으로 256KB 미만 저장·읽기 성공", () => {
  const repo = makeGitRepo("dirty-cap");
  const dataDir = join(repo, ".data");
  try {
    const genDir = join(repo, "generated");
    mkdirSync(genDir, { recursive: true });
    for (let i = 0; i < 1500; i++) writeFileSync(join(genDir, `f-${i}.mjs`), "export const x=1;\n");
    const git = readGitLedger(repo);
    const saved = saveHandoffSnapshot({ cwd: repo, gitRoot: repo, gitLedger: git, dataDir, objective: "캡핑 테스트" });
    assert.equal(saved.ok, true);
    assert.equal(saved.record.machineEvidence.dirtyFiles.length, 200);
    assert.ok(saved.record.machineEvidence.dirtyFileTotalCount >= 1500);
    const wk = computeWorkspaceKey(repo, repo);
    assert.ok(statSync(join(dataDir, "handoffs", wk, `${saved.snapshotId}.json`)).size < 64 * 1024);
    const loaded = loadHandoffSnapshot({ cwd: repo, gitRoot: repo, snapshotId: saved.snapshotId, gitLedger: git, dataDir });
    assert.equal(loaded.ok, true);

    // 심볼릭 링크 거부(fail-closed)
    const symData = join(repo, ".sym-data");
    const victim = join(repo, ".victim");
    mkdirSync(symData, { recursive: true });
    mkdirSync(victim, { recursive: true });
    symlinkSync(victim, join(symData, "handoffs"));
    assert.equal(saveHandoffSnapshot({ cwd: repo, gitRoot: repo, gitLedger: git, dataDir: symData }).ok, false);
    assert.equal(loadHandoffSnapshot({ cwd: repo, gitRoot: repo, gitLedger: git, dataDir: symData }).ok, false);
    assert.deepEqual(readdirSync(victim), []);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("MCP 출력과 scripts 전체에 '새 세션' 전가 문구 0건", () => {
  const repo = makeGitRepo("no-session-shift");
  const dataDir = join(repo, ".data");
  try {
    const mcp = createMcpServerHandler({ cwd: repo, dataDir });
    const res = mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage_handoff", arguments: { action: "save", objective: "테스트" } } });
    assert.doesNotMatch(res.result.content[0].text, /새 세션/);
    const loaded = loadHandoffSnapshot({ cwd: repo, dataDir, gitLedger: readGitLedger(repo) });
    assert.equal(loaded.ok, true);
    assert.doesNotMatch(loaded.formattedText, /새 세션/);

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

test("Git worktree 공통 workspaceKey: 메인 저장소와 linked worktree 간 스냅샷 공유", () => {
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
  } finally {
    try { execFileSync("git", ["worktree", "remove", "--force", wtDir], { cwd: repo, stdio: "ignore" }); } catch {}
    rmSync(join(wtDir, ".."), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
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

    const preflightAgy = handlePreInvocation({ prompt: "/preflight 검토 요청", cwd: repo }, { dataDir });
    assert.match(String(preflightAgy?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /hstack-challenger/);
    const preflightClaude = handlePreInvocation({ prompt: "/hstack:preflight 검토 요청", cwd: repo }, { dataDir });
    assert.match(String(preflightClaude?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /hstack-challenger/);
    const oldPreflight = handlePreInvocation({ prompt: "/hstack-preflight 검토 요청", cwd: repo }, { dataDir });
    assert.doesNotMatch(String(oldPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /hstack-challenger/);
    const pathPreflight = handlePreInvocation({ prompt: "skills/preflight/SKILL.md 파일 읽어줘", cwd: repo }, { dataDir });
    assert.doesNotMatch(String(pathPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /hstack-challenger/);
    const urlPreflight = handlePreInvocation({ prompt: "https://example.com/api/preflight 확인해줘", cwd: repo }, { dataDir });
    assert.doesNotMatch(String(urlPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /hstack-challenger/);
    const midSlashPreflight = handlePreInvocation({ prompt: "먼저 /preflight 검토해줘", cwd: repo }, { dataDir });
    assert.match(String(midSlashPreflight?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /hstack-challenger/);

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
