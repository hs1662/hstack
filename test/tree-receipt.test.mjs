// 행동 테스트 4: 작업 트리 지문·기준선·영수증 기반 Stop 판정 및 매처 완결성 회귀 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readJsonSafe, sha256 } from "../scripts/core/io.mjs";
import { SHELL_TOOL_NAMES, SUBAGENT_TOOL_NAMES, WRITE_TOOL_NAMES } from "../scripts/governance/constants.mjs";
import { computeWorktreeFingerprint, readTurnBaseline } from "../scripts/governance/tree-receipt.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { handleStop } from "../scripts/stop.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `hstack-t4-${prefix}-`));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "sample", type: "module", scripts: { test: "node --test" } }) + "\n");
  writeFileSync(join(dir, "src/app.mjs"), "export const x = 1;\n");
  writeFileSync(join(dir, "src/app.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n');
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function writeAgyTurn(tp, toolCalls, opts = {}) {
  const rows = [
    { step_index: 0, type: "USER_INPUT", content: "작업 수행" },
    { step_index: 1, type: "PLANNER_RESPONSE", content: "실행", tool_calls: toolCalls },
    { step_index: 2, type: "GENERIC", status: "DONE", content: "ok" },
  ];
  if (opts.verified) {
    rows.push(
      { step_index: 3, type: "PLANNER_RESPONSE", content: "테스트", tool_calls: [{ name: "run_command", args: { CommandLine: "node --test" } }] },
      { step_index: 4, type: "GENERIC", status: "DONE", content: "Command exited with code 0.\n\nCommand output:\n# pass 1" },
    );
  }
  writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function countFiles(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    total += e.isDirectory() ? countFiles(join(dir, e.name)) : 1;
  }
  return total;
}

test("회귀(Wave2-Stop): G1 4경우(sed -i, 리다이렉트, git apply, hstack-worker) 작업 트리 변경 시 Stop 차단", () => {
  const cases = [
    {
      name: "sed_i",
      toolCall: { name: "run_command", args: { CommandLine: "sed -i 's/x = 1/x = 2/' src/app.mjs" } },
      mutate: (repo) => writeFileSync(join(repo, "src/app.mjs"), "export const x = 2;\n"),
    },
    {
      name: "redirect",
      toolCall: { name: "run_command", args: { CommandLine: "echo 'export const x = 3;' > src/app.mjs" } },
      mutate: (repo) => writeFileSync(join(repo, "src/app.mjs"), "export const x = 3;\n"),
    },
    {
      name: "git_apply",
      toolCall: { name: "run_command", args: { CommandLine: "git apply patch.diff" } },
      mutate: (repo) => writeFileSync(join(repo, "src/app.mjs"), "export const x = 4;\n"),
    },
    {
      name: "worker",
      toolCall: { name: "invoke_subagent", args: { TypeName: "hstack-worker", Prompt: "src/app.mjs 수정" } },
      beforeMutate: (repo, convId, dataDir) => {
        const busyStop = handleStop({ conversationId: convId, rootConversationId: convId, cwd: repo, fullyIdle: false, terminationReason: "NO_TOOL_CALL" }, { dataDir });
        assert.deepEqual(busyStop, {});
      },
      mutate: (repo) => writeFileSync(join(repo, "src/app.mjs"), "export const x = 5;\n"),
    },
  ];
  for (const c of cases) {
    const repo = makeGitRepo(`g1-${c.name}`);
    const dataDir = mkdtempSync(join(tmpdir(), `hstack-t4-d-${c.name}-`));
    try {
      const convId = `conv-${c.name}`;
      const tp = join(repo, `${c.name}.jsonl`);
      handlePreToolGate({ conversationId: convId, cwd: repo, transcriptPath: tp, toolCall: c.toolCall }, { dataDir });
      if (c.beforeMutate) c.beforeMutate(repo, convId, dataDir);
      c.mutate(repo);
      writeAgyTurn(tp, [c.toolCall]);
      const res = handleStop({ conversationId: convId, cwd: repo, transcriptPath: tp, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir });
      assert.equal(res.decision, "block", `${c.name} 수정 턴은 Stop에서 차단되어야 함`);
      assert.equal(existsSync(join(dataDir, "turn-baselines", `${sha256(convId)}.json`)), true, "차단 시 기준선 유지");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("회귀(Wave2-Receipt): 영수증 허용·재수정 차단·커밋만 허용·문서 면제·무변경 허용·다중 세션 영수증·비-Git 폴백", () => {
  // 1. 영수증 발급 -> 허용(기준선 삭제) -> 재수정 -> 차단, 그리고 커밋만 하면 허용
  const repo = makeGitRepo("receipt-lifecycle");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-t4-d-receipt-"));
  const tpDir = mkdtempSync(join(tmpdir(), "hstack-t4-tp-"));
  try {
    const conv1 = "sess-1";
    const tp1 = join(tpDir, "t1.jsonl");
    handlePreToolGate({ conversationId: conv1, cwd: repo, transcriptPath: tp1, toolCall: { name: "run_command", args: { CommandLine: "sed -i s/1/2/ src/app.mjs" } } }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), "export const x = 2;\n");
    handlePreToolGate({ conversationId: conv1, cwd: repo, transcriptPath: tp1, stepIdx: 4, toolCall: { name: "run_command", args: { CommandLine: "node --test" } } }, { dataDir });
    writeAgyTurn(tp1, [
      { name: "read_file", args: { Path: "src/app.mjs" } },
      { name: "run_command", args: { CommandLine: "sed -i s/1/2/ src/app.mjs" } },
    ], { verified: true });

    // 검증 없이 Stop -> 차단
    assert.equal(handleStop({ conversationId: conv1, cwd: repo, transcriptPath: tp1, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");

    // verify_completion 반려 -> 영수증 미생성 -> 여전히 차단
    const mcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: conv1, transcriptPath: tp1 });
    const failGate = mcp.callTool("verify_completion", {
      modified_files: ["src/app.mjs"], inspected_files: [], verification_runs: [], unverified_scope: [], self_assessment: "짧음",
    });
    assert.equal(failGate.isError, true);
    assert.equal(countFiles(join(dataDir, "tree-receipts")), 0);
    assert.equal(handleStop({ conversationId: conv1, cwd: repo, transcriptPath: tp1, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");

    // verify_completion 통과 -> 영수증 발급 -> Stop 허용 및 기준선 삭제
    const passGate = mcp.callTool("verify_completion", {
      modified_files: ["src/app.mjs"],
      inspected_files: ["src/app.mjs"],
      verification_runs: [{ command: "node --test", outcome: "pass" }],
      unverified_scope: [],
      self_assessment: "파일 확인 및 node --test 통과 확인 완료.",
    });
    assert.notEqual(passGate.isError, true);
    assert.equal(countFiles(join(dataDir, "tree-receipts")), 1);
    assert.deepEqual(handleStop({ conversationId: conv1, cwd: repo, transcriptPath: tp1, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
    assert.equal(existsSync(join(dataDir, "turn-baselines", `${sha256(conv1)}.json`)), false);

    // 영수증 뒤 커밋만 수행(새 턴) -> 트리는 동일하므로 영수증 유효, 허용
    const convCommit = "sess-commit";
    handlePreToolGate({ conversationId: convCommit, cwd: repo, transcriptPath: tp1, toolCall: { name: "run_command", args: { CommandLine: "git add -A" } } }, { dataDir });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "commit verified"], { cwd: repo });
    assert.deepEqual(handleStop({ conversationId: convCommit, cwd: repo, transcriptPath: tp1, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});

    // 영수증 뒤 다시 파일 수정(새 턴) -> 새 트리에는 영수증 없으므로 차단
    const conv2 = "sess-2";
    const tp2 = join(tpDir, "t2.jsonl");
    handlePreToolGate({ conversationId: conv2, cwd: repo, transcriptPath: tp2, toolCall: { name: "run_command", args: { CommandLine: "sed -i s/2/9/ src/app.mjs" } } }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), "export const x = 9;\n");
    writeAgyTurn(tp2, [{ name: "run_command", args: { CommandLine: "sed -i s/2/9/ src/app.mjs" } }]);
    assert.equal(handleStop({ conversationId: conv2, cwd: repo, transcriptPath: tp2, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");

    // 2. 두 세션이 서로 다른 트리에 영수증을 만들면 둘 다 남는다
    writeFileSync(join(repo, "src/app.mjs"), "export const x = 10;\n");
    handlePreToolGate({ conversationId: conv2, cwd: repo, transcriptPath: tp2, stepIdx: 4, toolCall: { name: "run_command", args: { CommandLine: "node --test" } } }, { dataDir });
    writeAgyTurn(tp2, [
      { name: "read_file", args: { Path: "src/app.mjs" } },
      { name: "edit_file", args: { Path: "src/app.mjs" } },
    ], { verified: true });
    const mcp2 = createMcpServerHandler({ cwd: repo, dataDir, conversationId: conv2, transcriptPath: tp2 });
    const pass2 = mcp2.callTool("verify_completion", {
      modified_files: ["src/app.mjs"],
      inspected_files: ["src/app.mjs"],
      verification_runs: [{ command: "node --test", outcome: "pass" }],
      unverified_scope: [],
      self_assessment: "두 번째 트리 영수증 발급 확인.",
    });
    assert.notEqual(pass2.isError, true);
    assert.equal(countFiles(join(dataDir, "tree-receipts")), 2);

    // 3. 문서만 바꾼 턴 허용 + 기준선 삭제
    const convDoc = "sess-doc";
    handlePreToolGate({ conversationId: convDoc, cwd: repo, transcriptPath: tp2, toolCall: { name: "write_file", args: { Path: "README.md", Content: "# hi\n" } } }, { dataDir });
    writeFileSync(join(repo, "README.md"), "# hi\n");
    assert.deepEqual(handleStop({ conversationId: convDoc, cwd: repo, transcriptPath: tp2, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
    assert.equal(existsSync(join(dataDir, "turn-baselines", `${sha256(convDoc)}.json`)), false);

    // 4. 트리가 그대로인 턴 허용 + 기준선 삭제
    const convNoop = "sess-noop";
    handlePreToolGate({ conversationId: convNoop, cwd: repo, transcriptPath: tp2, toolCall: { name: "run_command", args: { CommandLine: "git status" } } }, { dataDir });
    assert.deepEqual(handleStop({ conversationId: convNoop, cwd: repo, transcriptPath: tp2, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
    assert.equal(existsSync(join(dataDir, "turn-baselines", `${sha256(convNoop)}.json`)), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(tpDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }

  // 5. git 저장소가 아니면 기존 원장 판정과 결과가 같다
  const nonGit = mkdtempSync(join(tmpdir(), "hstack-t4-nongit-"));
  const ngData = mkdtempSync(join(tmpdir(), "hstack-t4-ngdata-"));
  try {
    const tpWrite = join(nonGit, "ng-write.jsonl");
    handlePreToolGate({ conversationId: "ng1", cwd: nonGit, transcriptPath: tpWrite, toolCall: { name: "edit_file", args: { Path: "a.js" } } }, { dataDir: ngData });
    writeAgyTurn(tpWrite, [{ name: "edit_file", args: { Path: "a.js" } }]);
    assert.equal(handleStop({ conversationId: "ng1", cwd: nonGit, transcriptPath: tpWrite, terminationReason: "NO_TOOL_CALL" }, { dataDir: ngData }).decision, "block");

    const tpShell = join(nonGit, "ng-shell.jsonl");
    handlePreToolGate({ conversationId: "ng2", cwd: nonGit, transcriptPath: tpShell, toolCall: { name: "run_command", args: { CommandLine: "echo hi" } } }, { dataDir: ngData });
    writeAgyTurn(tpShell, [{ name: "run_command", args: { CommandLine: "echo hi" } }]);
    assert.deepEqual(handleStop({ conversationId: "ng2", cwd: nonGit, transcriptPath: tpShell, terminationReason: "NO_TOOL_CALL" }, { dataDir: ngData }), {});
  } finally {
    rmSync(ngData, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
  }
});

test("회귀(Wave2-Matchers): WRITE/SHELL/SUBAGENT 모든 도구명이 양 호스트 pre-tool-gate matcher에 포함", () => {
  const agyHooks = readJsonSafe(join(REPO_ROOT, "hooks.json"), {});
  const agyGateMatcher = new RegExp(agyHooks["hstack-guard"].PreToolUse[1].matcher);
  const claudeHooks = readJsonSafe(join(REPO_ROOT, ".claude-plugin", "hooks.json"), {});
  const claudeGateMatcher = new RegExp(claudeHooks.hooks.PreToolUse[0].matcher);

  const agyOnly = new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "mcp_agy-fast_fast_apply_edits", "mcp_agy-fast_apply_edits", "run_command", "mcp_agy-fast_fast_run_checks", "invoke_subagent"]);
  const claudeOnly = new Set(["Edit", "Write", "NotebookEdit", "Bash", "PowerShell", "Agent", "Task"]);

  for (const name of [...WRITE_TOOL_NAMES, ...SHELL_TOOL_NAMES, ...SUBAGENT_TOOL_NAMES]) {
    if (agyOnly.has(name)) assert.equal(agyGateMatcher.test(name), true, `hooks.json matcher 누락: ${name}`);
    if (claudeOnly.has(name)) assert.equal(claudeGateMatcher.test(name), true, `.claude-plugin/hooks.json matcher 누락: ${name}`);
  }
});

test("단위(Wave2-Fingerprint): 지문 불변식·비트 반영·linked worktree·저장소 무오염", () => {
  const repo = makeGitRepo("fp-unit");
  const wtParent = mkdtempSync(join(tmpdir(), "hstack-t4-wt-"));
  const wtDir = join(wtParent, "linked");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-t4-data-"));
  try {
    const headTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repo, encoding: "utf8" }).trim();
    const objDir = join(repo, ".git", "objects");

    // 1. 깨끗한 트리에서는 HEAD^{tree}와 동일
    assert.equal(computeWorktreeFingerprint(repo, dataDir), headTree);

    // 2. .gitignore 무시 대상은 지문에 들어가지 않는다
    writeFileSync(join(repo, ".gitignore"), "ignored.tmp\n.data/\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "add gitignore"], { cwd: repo });
    const cleanWithIgnore = computeWorktreeFingerprint(repo, dataDir);
    writeFileSync(join(repo, "ignored.tmp"), "ignore me\n");
    assert.equal(computeWorktreeFingerprint(repo, dataDir), cleanWithIgnore);

    // 3. 수정 및 미추적 파일에 따라 바뀌고, git add / git commit 뒤에도 트리가 같으면 지문 동일
    writeFileSync(join(repo, "src/new.mjs"), "export const y = 2;\n");
    const dirtyTree = computeWorktreeFingerprint(repo, dataDir);
    assert.notEqual(dirtyTree, cleanWithIgnore);
    execFileSync("git", ["add", "src/new.mjs"], { cwd: repo });
    assert.equal(computeWorktreeFingerprint(repo, dataDir), dirtyTree);
    execFileSync("git", ["commit", "-q", "-m", "commit new"], { cwd: repo });
    assert.equal(computeWorktreeFingerprint(repo, dataDir), dirtyTree);

    // 4. skip-worktree와 assume-unchanged 비트가 걸린 파일 수정 반영 + 원본 비트·status·objects 불변
    writeFileSync(join(repo, "src/assume.mjs"), "export const a = 1;\n");
    execFileSync("git", ["add", "src/assume.mjs"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "add assume"], { cwd: repo });
    execFileSync("git", ["update-index", "--skip-worktree", "src/app.mjs"], { cwd: repo });
    execFileSync("git", ["update-index", "--assume-unchanged", "src/assume.mjs"], { cwd: repo });
    const baseFlagged = computeWorktreeFingerprint(repo, dataDir);

    writeFileSync(join(repo, "src/app.mjs"), "export const x = 777;\n");
    writeFileSync(join(repo, "src/assume.mjs"), "export const a = 888;\n");
    const beforeStatus = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    const beforeBits = execFileSync("git", ["ls-files", "-v"], { cwd: repo, encoding: "utf8" });
    const beforeObjCount = countFiles(objDir);

    const flaggedModified = computeWorktreeFingerprint(repo, dataDir);
    assert.notEqual(flaggedModified, baseFlagged);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }), beforeStatus);
    assert.equal(execFileSync("git", ["ls-files", "-v"], { cwd: repo, encoding: "utf8" }), beforeBits);
    assert.equal(countFiles(objDir), beforeObjCount);

    // 5. linked worktree에서도 동작하며 저장소 .git/objects 파일 수를 늘리지 않음
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-fp", wtDir], { cwd: repo });
    const wtClean = computeWorktreeFingerprint(wtDir, dataDir);
    assert.equal(wtClean, execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: wtDir, encoding: "utf8" }).trim());
    writeFileSync(join(wtDir, "src/wt-file.mjs"), "export const w = 1;\n");
    const beforeWtObjs = countFiles(objDir);
    const wtDirty = computeWorktreeFingerprint(wtDir, dataDir);
    assert.notEqual(wtDirty, wtClean);
    assert.equal(countFiles(objDir), beforeWtObjs);
    assert.ok(countFiles(join(dataDir, "git-objects")) > 0);
  } finally {
    try { execFileSync("git", ["worktree", "remove", "--force", wtDir], { cwd: repo, stdio: "ignore" }); } catch {}
    rmSync(wtParent, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("회귀(Wave3-Baseline): 워커 경합·워커 Stop 격리·root 부재·재진입·반복 상한·턴 시작 기준선·오래 남은 기준선", () => {
  const mkData = (tag) => mkdtempSync(join(tmpdir(), `hstack-t4-w3-${tag}-`));

  // 1·2. 워커 경합 (Antigravity 비유휴 + Claude background_tasks running)
  {
    const repo = makeGitRepo("w3-race");
    const dataDir = mkData("race");
    try {
      handlePreToolGate({ conversationId: "P", rootConversationId: "P", cwd: repo, toolCall: { name: "invoke_subagent", args: { TypeName: "hstack-worker" } } }, { dataDir });
      assert.deepEqual(handleStop({ conversationId: "P", rootConversationId: "P", cwd: repo, fullyIdle: false, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 11;\n");
      assert.equal(handleStop({ conversationId: "P", rootConversationId: "P", cwd: repo, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");

      handlePreToolGate({ session_id: "CP", cwd: repo, hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "hstack-worker" } }, { dataDir });
      assert.deepEqual(handleStop({ session_id: "CP", cwd: repo, hook_event_name: "Stop", stop_hook_active: false, background_tasks: [{ id: "t1", type: "subagent", status: "running" }] }, { dataDir }), {});
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 12;\n");
      assert.equal(handleStop({ session_id: "CP", cwd: repo, hook_event_name: "Stop", stop_hook_active: false, background_tasks: [] }, { dataDir }).decision, "block");
    } finally { rmSync(dataDir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
  }

  // 3·4. Antigravity 워커 Stop 루트 기준선 판정(깨끗한 트리·영수증 트리 허용+기준선 보존, 미검증 트리 차단+blocks/상한 제외)
  {
    const repo = makeGitRepo("w3-worker-root");
    const dataDir = mkData("wroot");
    const tpDir = mkData("wroot-tp");
    try {
      const tp = join(tpDir, "w.jsonl");
      handlePreToolGate({ conversationId: "P", cwd: repo, toolCall: { name: "invoke_subagent", args: { TypeName: "hstack-worker" } } }, { dataDir });
      const basePath = join(dataDir, "turn-baselines", `${sha256("P")}.json`);
      const beforeRaw = readFileSyncCompat(basePath);
      // 3a. 깨끗한 트리에서 워커 Stop -> {} 및 부모 기준선 보존
      assert.deepEqual(handleStop({ conversationId: "W", rootConversationId: "P", cwd: repo, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
      assert.equal(existsSync(basePath), true);
      assert.equal(readFileSyncCompat(basePath), beforeRaw);

      // 3b. 루트 PreToolUse 뒤 미검증 수정 상태에서 워커 Stop -> block, 기준선 유지·blocks 무변경(상한 경로 미적용)
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 21;\n");
      for (let i = 0; i < 4; i++) {
        assert.equal(handleStop({ conversationId: "W", rootConversationId: "P", cwd: repo, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");
      }
      assert.equal(existsSync(basePath), true);
      assert.equal(readTurnBaseline("P", dataDir).blocks, 0);
      assert.equal(readFileSyncCompat(basePath), beforeRaw);

      // 3c. 워커가 node --test와 verify_completion을 통과해 영수증이 발급된 뒤 워커 Stop -> {} 및 부모 기준선 보존
      handlePreToolGate({ conversationId: "W", rootConversationId: "P", cwd: repo, transcriptPath: tp, stepIdx: 4, toolCall: { name: "run_command", args: { CommandLine: "node --test" } } }, { dataDir });
      writeAgyTurn(tp, [{ name: "read_file", args: { Path: "src/app.mjs" } }, { name: "edit_file", args: { Path: "src/app.mjs" } }], { verified: true });
      const mcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: "W", transcriptPath: tp });
      const vRes = mcp.callTool("verify_completion", {
        modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: [], self_assessment: "워커 수정 및 node --test 통과 확인.",
      });
      assert.notEqual(vRes.isError, true);
      assert.deepEqual(handleStop({ conversationId: "W", rootConversationId: "P", cwd: repo, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
      assert.equal(existsSync(basePath), true);

      // 4. 기준선 없는 워커 Stop -> {} 허용
      assert.deepEqual(handleStop({ conversationId: "W2", rootConversationId: "NOBASE", cwd: repo, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
    } finally {
      rmSync(tpDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 6·7. 재진입(stop_hook_active:true) 차단 + 같은 턴 3회 차단 뒤 4번째 허용(기준선 삭제 + Claude systemMessage + diagnostic)
  {
    const repo = makeGitRepo("w3-loop");
    const dataDir = mkData("loop");
    try {
      handlePreToolGate({ session_id: "CL", cwd: repo, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "src/app.mjs" } }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 31;\n");
      const r1 = handleStop({ session_id: "CL", cwd: repo, hook_event_name: "Stop", stop_hook_active: false }, { dataDir });
      const r2 = handleStop({ session_id: "CL", cwd: repo, hook_event_name: "Stop", stop_hook_active: true }, { dataDir });
      const r3 = handleStop({ session_id: "CL", cwd: repo, hook_event_name: "Stop", stop_hook_active: true }, { dataDir });
      assert.equal(r1.decision, "block");
      assert.equal(r2.decision, "block");
      assert.equal(r3.decision, "block");
      assert.match(r1.reason, /구버전 MCP 서버일 수 있으니 세션을 재시작하라/);
      const r4 = handleStop({ session_id: "CL", cwd: repo, hook_event_name: "Stop", stop_hook_active: true }, { dataDir });
      assert.equal(r4.decision, undefined);
      assert.ok(typeof r4.systemMessage === "string" && r4.systemMessage.length > 0);
      assert.equal(existsSync(join(dataDir, "turn-baselines", `${sha256("CL")}.json`)), false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
  }

  // 8. 턴 시작 훅만 거치고 매처 도구 없이 수정해도 차단
  {
    const repo = makeGitRepo("w3-start-only");
    const dataDir = mkData("startonly");
    const tpDir = mkData("tp8");
    try {
      const tp = join(tpDir, "t.jsonl");
      writeFileSync(tp, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "수정" }) + "\n");
      handlePreInvocation({ conversationId: "A8", cwd: repo, transcriptPath: tp, invocationNum: 0, prompt: "수정" }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 41;\n");
      assert.equal(handleStop({ conversationId: "A8", cwd: repo, transcriptPath: tp, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");

      handleClaude("UserPromptSubmit", { session_id: "C8", cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "수정" }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 42;\n");
      assert.equal(handleClaude("Stop", { session_id: "C8", cwd: repo, hook_event_name: "Stop", stop_hook_active: false }, { dataDir }).decision, "block");
    } finally {
      rmSync(tpDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 9. 오래 남은 기준선: 새 사용자 입력(동일 문장 포함) 시 교체, 재개 구간·Claude <task-notification> 시 미교체
  {
    const repo = makeGitRepo("w3-stale");
    const dataDir = mkData("stale");
    const tpDir = mkData("tp9");
    try {
      const tp = join(tpDir, "t.jsonl");
      writeFileSync(tp, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "확인해줘" }) + "\n");
      handlePreInvocation({ conversationId: "A9", cwd: repo, transcriptPath: tp, invocationNum: 0, prompt: "확인해줘" }, { dataDir });
      // Stop 없이 사람이 직접 수정
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 51;\n");
      // 재개 구간(SYSTEM_MESSAGE만 추가, USER_INPUT step 변화 없음)에서는 교체되지 않아 차단 유지
      writeFileSync(tp, [
        { step_index: 0, type: "USER_INPUT", content: "확인해줘" },
        { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] sender=w1 content=done" },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      handlePreInvocation({ conversationId: "A9", cwd: repo, transcriptPath: tp, invocationNum: 0, prompt: "확인해줘" }, { dataDir });
      assert.equal(handleStop({ conversationId: "A9", cwd: repo, transcriptPath: tp, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");

      // 2턴 새 USER_INPUT(같은 문장 재입력 포함, step_index 증가) -> 기준선 교체 -> 읽기만 한 2턴 Stop 허용
      writeFileSync(tp, [
        { step_index: 0, type: "USER_INPUT", content: "확인해줘" },
        { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] sender=w1 content=done" },
        { step_index: 4, type: "USER_INPUT", content: "확인해줘" },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      handlePreInvocation({ conversationId: "A9", cwd: repo, transcriptPath: tp, invocationNum: 0, prompt: "확인해줘" }, { dataDir });
      assert.deepEqual(handleStop({ conversationId: "A9", cwd: repo, transcriptPath: tp, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});

      // Claude: <task-notification> 프롬프트로는 기준선 미교체, 일반 프롬프트로만 교체
      handleClaude("UserPromptSubmit", { session_id: "C9", cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "작업" }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 52;\n");
      handleClaude("UserPromptSubmit", { session_id: "C9", cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "<task-notification>\n<status>completed</status>\n</task-notification>" }, { dataDir });
      assert.equal(handleClaude("Stop", { session_id: "C9", cwd: repo, hook_event_name: "Stop", stop_hook_active: false }, { dataDir }).decision, "block");
      handleClaude("UserPromptSubmit", { session_id: "C9", cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "읽어줘" }, { dataDir });
      assert.deepEqual(handleClaude("Stop", { session_id: "C9", cwd: repo, hook_event_name: "Stop", stop_hook_active: false }, { dataDir }), {});
    } finally {
      rmSync(tpDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

function readFileSyncCompat(p) {
  return JSON.stringify(readJsonSafe(p, null));
}

test("회귀(Wave3-TOCTOU): 검증 시점 트리와 현재 트리 불일치 시 R6 반려·영수증 미발급·Stop 차단", () => {
  // 1. Antigravity: edit_file -> node --test 통과 -> sed -i(트리 변경) -> verify_completion R6 반려 + 영수증 0 + Stop block
  {
    const repo = makeGitRepo("toctou-agy");
    const dataDir = mkdtempSync(join(tmpdir(), "hstack-t4-toctou-d-"));
    const tpDir = mkdtempSync(join(tmpdir(), "hstack-t4-toctou-tp-"));
    try {
      const tp = join(tpDir, "t.jsonl");
      const cid = "toctou-agy-1";
      handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 1, toolCall: { name: "edit_file", args: { Path: "src/app.mjs" } } }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 2;\n");
      handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 4, toolCall: { name: "run_command", args: { CommandLine: "node --test" } } }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 'UNVERIFIED';\n");
      writeFileSync(tp, [
        { step_index: 0, type: "USER_INPUT", content: "수정" },
        { step_index: 1, type: "PLANNER_RESPONSE", content: "읽고 수정", tool_calls: [{ name: "read_file", args: { Path: "src/app.mjs" } }, { name: "edit_file", args: { Path: "src/app.mjs" } }] },
        { step_index: 2, type: "GENERIC", status: "DONE", content: "ok" },
        { step_index: 3, type: "PLANNER_RESPONSE", content: "테스트", tool_calls: [{ name: "run_command", args: { CommandLine: "node --test" } }] },
        { step_index: 4, type: "GENERIC", status: "DONE", content: "Command exited with code 0.\n\nCommand output:\n# pass 1" },
        { step_index: 5, type: "PLANNER_RESPONSE", content: "변조", tool_calls: [{ name: "run_command", args: { CommandLine: "sed -i s/2/UNVERIFIED/ src/app.mjs" } }] },
        { step_index: 6, type: "GENERIC", status: "DONE", content: "Command exited with code 0." },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const mcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: cid, transcriptPath: tp });
      const res = mcp.callTool("verify_completion", {
        modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: [], self_assessment: "수정 및 node --test 통과.",
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /R6/);
      assert.equal(countFiles(join(dataDir, "tree-receipts")), 0);
      assert.equal(handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");
    } finally {
      rmSync(tpDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 2. Claude 백그라운드 Bash: 원래 tool_use_id 키로 검증 트리 조회, 테스트가 추적 파일을 바꾸면 R6 반려
  {
    const repo = makeGitRepo("toctou-claude");
    const dataDir = mkdtempSync(join(tmpdir(), "hstack-t4-toctou-cd-"));
    const tpDir = mkdtempSync(join(tmpdir(), "hstack-t4-toctou-ctp-"));
    try {
      const tp = join(tpDir, "c.jsonl");
      const sid = "toctou-c1";
      handlePreToolGate({ session_id: sid, cwd: repo, transcript_path: tp, hook_event_name: "PreToolUse", tool_name: "Edit", tool_use_id: "e1", tool_input: { file_path: "src/app.mjs" } }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 20;\n");
      handlePreToolGate({ session_id: sid, cwd: repo, transcript_path: tp, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "b1", tool_input: { command: "node --test", run_in_background: true } }, { dataDir });
      // 테스트 자체가 추적 파일을 변조한 상황 (트랜스크립트에는 추가 Edit 없음)
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 999;\n");
      writeFileSync(tp, [
        { type: "user", sessionId: sid, message: { role: "user", content: "수정" } },
        { type: "assistant", sessionId: sid, uuid: "a1", message: { role: "assistant", content: [
          { type: "tool_use", id: "r1", name: "Read", input: { file_path: "src/app.mjs" } },
          { type: "tool_use", id: "e1", name: "Edit", input: { file_path: "src/app.mjs" } },
          { type: "tool_use", id: "b1", name: "Bash", input: { command: "node --test", run_in_background: true } },
        ] } },
        { type: "user", sessionId: sid, toolUseResult: {}, message: { role: "user", content: [
          { type: "tool_result", tool_use_id: "r1", content: "ok" },
          { type: "tool_result", tool_use_id: "e1", content: "ok" },
          { type: "tool_result", tool_use_id: "b1", content: "Command running in background" },
        ] } },
        { type: "user", sessionId: sid, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>\n<tool-use-id>b1</tool-use-id>\n<status>completed</status>\n<summary>Background command \"node --test\" completed (exit code 0)</summary>\n</task-notification>" } },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const gateHook = handlePreToolGate({ session_id: sid, cwd: repo, transcript_path: tp, hook_event_name: "PreToolUse", tool_name: "mcp__plugin_hstack_gate__verify_completion", tool_input: {} }, { dataDir });
      const tok = gateHook.hookSpecificOutput.updatedInput._hstack_context_token;
      const mcp = createMcpServerHandler({ host: "claude", dataDir });
      const res = mcp.callTool("verify_completion", {
        _hstack_context_token: tok,
        modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: [], self_assessment: "백그라운드 테스트 통과.",
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /R6/);
      assert.match(res.content[0].text, /마지막 검증 뒤 작업 트리가 바뀌었다/);
      assert.equal(countFiles(join(dataDir, "tree-receipts")), 0);
      assert.equal(handleStop({ session_id: sid, cwd: repo, transcript_path: tp, hook_event_name: "Stop" }, { dataDir }).decision, "block");
    } finally {
      rmSync(tpDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 3. 사전 verify-trees 기록이 없으면 영수증을 발급하지 않는다
  {
    const repo = makeGitRepo("toctou-no-rec");
    const dataDir = mkdtempSync(join(tmpdir(), "hstack-t4-toctou-nd-"));
    const tpDir = mkdtempSync(join(tmpdir(), "hstack-t4-toctou-ntp-"));
    try {
      const tp = join(tpDir, "n.jsonl");
      const cid = "toctou-norec";
      handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 1, toolCall: { name: "edit_file", args: { Path: "src/app.mjs" } } }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), "export const x = 33;\n");
      writeAgyTurn(tp, [{ name: "read_file", args: { Path: "src/app.mjs" } }, { name: "edit_file", args: { Path: "src/app.mjs" } }], { verified: true });
      const mcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: cid, transcriptPath: tp });
      mcp.callTool("verify_completion", {
        modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: [], self_assessment: "완료.",
      });
      assert.equal(countFiles(join(dataDir, "tree-receipts")), 0);
    } finally {
      rmSync(tpDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("회귀(Wave3-Objects): 대화별 git-objects 격리·종료/교체 시 정리 및 MCP 임시 객체 디렉터리 삭제", () => {
  const repo = makeGitRepo("obj-cleanup");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-t4-obj-d-"));
  const tpDir = mkdtempSync(join(tmpdir(), "hstack-t4-obj-tp-"));
  try {
    const tp = join(tpDir, "obj.jsonl");
    const cid = "conv-obj-1";
    const objScopeDir = join(dataDir, "git-objects", sha256(cid));
    writeFileSync(tp, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "작업 1" }) + "\n");
    handlePreInvocation({ conversationId: cid, cwd: repo, transcriptPath: tp, invocationNum: 0, prompt: "작업 1" }, { dataDir });
    assert.equal(existsSync(objScopeDir), true, "대화별 git-objects/<sha> 디렉터리가 생성되어야 함");

    writeFileSync(join(repo, "src/app.mjs"), "export const x = 77;\n");
    handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 4, toolCall: { name: "run_command", args: { CommandLine: "node --test" } } }, { dataDir });
    writeAgyTurn(tp, [{ name: "read_file", args: { Path: "src/app.mjs" } }, { name: "edit_file", args: { Path: "src/app.mjs" } }], { verified: true });
    const mcp = createMcpServerHandler({ cwd: repo, dataDir, conversationId: cid, transcriptPath: tp });
    const gateRes = mcp.callTool("verify_completion", {
      modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"],
      verification_runs: [{ command: "node --test", outcome: "pass" }],
      unverified_scope: [], self_assessment: "객체 정리 확인.",
    });
    assert.notEqual(gateRes.isError, true);
    // MCP 임시 객체 디렉터리(tmp-*)가 남지 않아야 함
    const subEntries = readdirSync(join(dataDir, "git-objects"));
    assert.equal(subEntries.some((n) => n.startsWith("tmp-")), false, `임시 객체 디렉터리 잔존: ${subEntries.join(",")}`);

    // Stop 허용 시 대화별 객체 디렉터리 삭제
    assert.deepEqual(handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
    assert.equal(existsSync(objScopeDir), false, "Stop 허용 뒤 대화별 객체 디렉터리가 삭제되어야 함");

    // 턴 시작 교체 시 기존 객체 디렉터리를 정리하고 새 객체로 재계산하며, 문서 면제 diff도 정상 작동
    writeFileSync(tp, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "턴 2" }) + "\n");
    handlePreInvocation({ conversationId: cid, cwd: repo, transcriptPath: tp, invocationNum: 0, prompt: "턴 2" }, { dataDir });
    assert.equal(existsSync(objScopeDir), true);
    writeFileSync(join(repo, "README.md"), "# doc update\n");
    assert.deepEqual(handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, { dataDir }), {});
    assert.equal(existsSync(objScopeDir), false);
  } finally {
    rmSync(tpDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("회귀(Wave3b-BusyCap): 비유휴 상한 도달 시 기준선 보존·blocks 0 초기화 및 최종 유휴 Stop 차단", () => {
  const repo = makeGitRepo("w3b-busy-cap");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-t4-busycap-"));
  try {
    const sid = "S-BUSY";
    const busy = [{ id: "w1", type: "subagent", status: "running" }];
    // 1. Agent PreToolUse
    handlePreToolGate({ session_id: sid, hook_event_name: "PreToolUse", cwd: repo, tool_name: "Agent", tool_use_id: "t0", tool_input: {} }, { dataDir });
    // 2. 파일 수정
    writeFileSync(join(repo, "src/app.mjs"), "export const x = 201;\n");
    // 3. background_tasks: running 상태 Stop 4회
    for (let i = 1; i <= 3; i++) {
      const r = handleStop({ session_id: sid, hook_event_name: "Stop", cwd: repo, stop_hook_active: i > 1, background_tasks: busy }, { dataDir });
      assert.equal(r.decision, "block", `${i}번째 비유휴 Stop은 차단되어야 함`);
    }
    const r4 = handleStop({ session_id: sid, hook_event_name: "Stop", cwd: repo, stop_hook_active: true, background_tasks: busy }, { dataDir });
    assert.equal(r4.decision, undefined);
    assert.ok(typeof r4.systemMessage === "string" && r4.systemMessage.length > 0, "4번째 비유휴 Stop은 systemMessage를 반환해야 함");
    const baselineAfterBusyCap = readTurnBaseline(sid, dataDir);
    assert.equal(baselineAfterBusyCap.exists, true, "비유휴 상한 후에도 기준선 파일이 남아 있어야 함");
    assert.equal(baselineAfterBusyCap.blocks, 0, "비유휴 상한 후 blocks가 0으로 초기화되어야 함");
    // 4. 같은 session_id로 워커 Bash PreToolUse (수정 없음)
    handlePreToolGate({ session_id: sid, hook_event_name: "PreToolUse", cwd: repo, tool_name: "Bash", tool_use_id: "t5", agent_id: "w1", tool_input: { command: "node --test 2>&1 | tail -n 15" } }, { dataDir });
    // 5. background_tasks: [] 상태 유휴 Stop -> 차단
    const rFinal = handleStop({ session_id: sid, hook_event_name: "Stop", cwd: repo, stop_hook_active: false, background_tasks: [] }, { dataDir });
    assert.equal(rFinal.decision, "block");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
