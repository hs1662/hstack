// 행동 테스트 4: 작업 트리 지문·기준선·영수증 기반 Stop 판정 및 매처 완결성 회귀 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readJsonSafe, sha256 } from "../scripts/core/io.mjs";
import { SHELL_TOOL_NAMES, SUBAGENT_TOOL_NAMES, WRITE_TOOL_NAMES } from "../scripts/governance/constants.mjs";
import { computeWorktreeFingerprint } from "../scripts/governance/tree-receipt.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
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
      c.mutate(repo);
      writeAgyTurn(tp, [c.toolCall]);
      const res = handleStop({ conversationId: convId, cwd: repo, transcriptPath: tp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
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
