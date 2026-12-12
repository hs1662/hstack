// 네이티브 genius-harness 브리지(고속 타깃 RevertProof 축소·보안 불변식·타임아웃 확장·폴백) + loop2 Tree-Hash Seal 영구 종결
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanGitEnv } from "../scripts/core/io.mjs";
import {
  resolveNativeGateMode, resolveNativeHarnessBinary, resolveNativeVerifyTimeoutMs, runNativeVerify,
} from "../scripts/governance/native-harness.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { createMcpServerHandler, planNativeVerifyExecution } from "../scripts/mcp/server.mjs";
import * as loopScope from "../scripts/loop2/scope.mjs";
import { runCliLoop2, runLoop2 } from "../scripts/loop2/runner.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SERVER_PATH = join(REPO_ROOT, "scripts/mcp/server.mjs");

function makeSampleRepo(prefix, slowMs = 2400) {
  const dir = mkdtempSync(join(tmpdir(), `hstack-nl-${prefix}-`));
  const git = (args) => execFileSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "n@example.test"]);
  git(["config", "user.name", "Tester"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "src/math.mjs"), "export const add = (a, b) => a - b;\nexport const mul = (a, b) => a * b;\n");
  writeFileSync(join(dir, "src/orphan.mjs"), "export const v = 1;\n");
  writeFileSync(join(dir, "test/math.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; import { mul } from "../src/math.mjs"; test("mul", () => assert.equal(mul(2, 3), 6));\n');
  writeFileSync(join(dir, "test/slow.test.mjs"), `import test from "node:test"; import assert from "node:assert/strict"; test("slow", async () => { await new Promise((r) => setTimeout(r, ${slowMs})); assert.equal(1, 1); });\n`);
  writeFileSync(join(dir, "test/tiers.mjs"), 'import { spawnSync } from "node:child_process"; process.exit(spawnSync(process.execPath, ["--test", "test/math.test.mjs", "test/slow.test.mjs"], { stdio: "inherit" }).status ?? 1);\n');
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  return { dir, git };
}

function writeTranscript(tp, mod, inspected, verifyCmd) {
  const rows = [
    { step_index: 0, type: "USER_INPUT", content: "수정 후 검증" },
    { step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: inspected.map((p, i) => ({ id: `r${i}`, name: "read_file", args: { Path: p } })) },
    ...inspected.map((_, i) => ({ step_index: 2 + i, type: "GENERIC", tool_call_id: `r${i}`, status: "DONE", content: "ok" })),
    { step_index: 10, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "w1", name: "edit_file", args: { Path: mod } }] },
    { step_index: 11, type: "GENERIC", tool_call_id: "w1", status: "DONE", content: "ok" },
    { step_index: 12, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "v1", name: "run_command", args: { CommandLine: verifyCmd } }] },
    { step_index: 13, type: "GENERIC", tool_call_id: "v1", status: "DONE", content: "Command exited with code 0." },
  ];
  writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function createMockNativeHarnessBin(dir) {
  const binPath = join(dir, "mock-genius-harness");
  const script = `#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] !== "verify") process.exit(2);
let workdir = process.cwd(), baseRef = "", hmacEnv = "";
const cmds = [];
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--workdir" && args[i + 1]) workdir = args[++i];
  else if (args[i] === "--base-ref" && args[i + 1]) baseRef = args[++i];
  else if (args[i] === "--verify-cmd" && args[i + 1]) cmds.push(args[++i]);
  else if (args[i] === "--hmac-secret-env" && args[i + 1]) hmacEnv = args[++i];
}
if (!hmacEnv || !process.env[hmacEnv] || !cmds.length) {
  process.stderr.write("missing required verify args\\n");
  process.exit(1);
}
const git = (a) => execFileSync("git", a, { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
const snapTree = () => {
  const st = git(["status", "--porcelain"]);
  const tracked = git(["diff", "HEAD"]);
  return st + "\\n---\\n" + tracked;
};
const skipNeedle = "test" + "." + "skip" + "(";
const onlyNeedle = "test" + "." + "only" + "(";
const changed = git(["status", "--porcelain"]).split(/\\r?\\n/).map((l) => l.slice(3).trim()).filter(Boolean);
for (const rel of changed) {
  try {
    const body = readFileSync(join(workdir, rel), "utf8");
    if (body.includes(skipNeedle) || body.includes(onlyNeedle)) {
      process.stdout.write(JSON.stringify({ gate_verified: false, exit_code: 1, error: "reward hacking: skip injection detected in " + rel }) + "\\n");
      process.exit(1);
    }
  } catch {}
}
const pre = snapTree();
for (const c of cmds) {
  const r = spawnSync("sh", ["-c", c], { cwd: workdir, encoding: "utf8" });
  if (r.status !== 0) {
    process.stdout.write(JSON.stringify({ gate_verified: false, exit_code: r.status || 1, error: (r.stderr || r.stdout || "command failed").slice(0, 400) }) + "\\n");
    process.exit(r.status || 1);
  }
}
const post = snapTree();
if (pre !== post) {
  process.stdout.write(JSON.stringify({ gate_verified: false, exit_code: 86, error: "tree mutated during verification (tree_pre!=tree_post)" }) + "\\n");
  process.exit(86);
}
const head = git(["rev-parse", "HEAD"]);
process.stdout.write(JSON.stringify({
  gate_verified: true,
  gate: "GateTestVerified",
  receipt: {
    receipt_id: "rcpt-mock-ci",
    tree_sha_pre: "0".repeat(40),
    tree_sha_post: "0".repeat(40),
    git_head: head,
    policy_hash: "1".repeat(64),
    diff_guard_clean: true,
    revert_proved: Boolean(baseRef),
    seal_hmac_sha256: "2".repeat(64),
  },
}) + "\\n");
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

test("네이티브 게이트: 1-hop 고속 타깃 RevertProof 축소·보안 불변식 3종·타임아웃 확장·0-의존성 폴백", () => {
  assert.equal(resolveNativeGateMode({ HSTACK_NATIVE_GATE: "0" }), "off");
  assert.equal(resolveNativeHarnessBinary({ HSTACK_NATIVE_GATE: "0" }).available, false);
  assert.ok(resolveNativeVerifyTimeoutMs({ commands: ["node test/tiers.mjs full"], baseRef: "HEAD", env: {}, config: {} }) >= 240_000);
  assert.equal(resolveNativeVerifyTimeoutMs({ commands: ["node --test"], baseRef: "HEAD", env: { HSTACK_NATIVE_VERIFY_TIMEOUT_MS: "420000" }, config: { nativeVerifyTimeoutMs: 200_000 } }), 420_000);

  const outer = mkdtempSync(join(tmpdir(), "hstack-ng-"));
  const dataDir = join(outer, "data");
  const repo = makeSampleRepo("pass", 2500);
  try {
    const cid = "c-narrow";
    const tp = join(outer, "t.jsonl");
    handlePreInvocation({ conversationId: cid, cwd: repo.dir, invocationNum: 0, prompt: "add 수정" }, { dataDir });
    writeFileSync(join(repo.dir, "src/math.mjs"), "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n");
    writeFileSync(join(repo.dir, "test/math.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; import { add, mul } from "../src/math.mjs"; test("mul", () => assert.equal(mul(2, 3), 6)); test("add", () => assert.equal(add(2, 3), 5));\n');

    const fullCmd = "node test/tiers.mjs full";
    handlePreToolGate({ conversationId: cid, cwd: repo.dir, transcriptPath: tp, stepIdx: 12, toolCall: { name: "run_command", args: { CommandLine: fullCmd } } }, { dataDir });
    writeTranscript(tp, "src/math.mjs", ["src/math.mjs", "test/math.test.mjs"], fullCmd);

    // 0-의존성 계약: 바이너리가 없는 환경에서 force 모드는 native_binary_missing 차단, auto 모드는 순수 Node 폴백 통과
    const noBinEnv = { ...process.env, PATH: "/nonexistent", HSTACK_NO_DEFAULT_NATIVE_BIN: "1" };
    const missingForce = runNativeVerify({ cwd: repo.dir, commands: ["node --test test/math.test.mjs"], baseRef: "HEAD", dataDir, env: { ...noBinEnv, HSTACK_NATIVE_GATE: "1" } });
    assert.equal(missingForce.passed, false);
    assert.equal(missingForce.failureKind, "native_binary_missing");
    const autoFallbackMcp = createMcpServerHandler({ cwd: repo.dir, dataDir, conversationId: cid, transcriptPath: tp, env: { ...noBinEnv, HSTACK_NATIVE_GATE: "auto" } });
    const autoFallbackRes = autoFallbackMcp.callTool("verify_completion", {
      modified_files: ["src/math.mjs", "test/math.test.mjs"], inspected_files: ["src/math.mjs", "test/math.test.mjs"],
      verification_runs: [{ command: fullCmd, outcome: "pass" }], unverified_scope: [], self_assessment: "바이너리 미설치 auto 폴백 통과 확인",
    });
    assert.notEqual(autoFallbackRes.isError, true, autoFallbackRes.content?.[0]?.text);
    const autoFallbackBody = JSON.parse(autoFallbackRes.content[0].text.trim().split(/\r?\n/).pop());
    assert.equal(autoFallbackBody.nativeGate, undefined);

    // 실 바이너리가 있으면 실 바이너리로, 클린 CI 러너에서는 동일 CLI 계약의 실행형 스텁 바이너리로 전체 네이티브 브리지 검증
    const realBin = resolveNativeHarnessBinary(process.env);
    const nativeEnv = realBin.available
      ? { ...process.env, HSTACK_NATIVE_GATE: "1", HSTACK_NATIVE_VERIFY_TIMEOUT_MS: "3500" }
      : { ...process.env, HSTACK_NATIVE_GATE: "1", HSTACK_NATIVE_BIN: createMockNativeHarnessBin(outer), HSTACK_NATIVE_VERIFY_TIMEOUT_MS: "3500" };

    const started = Date.now();
    const mcp = createMcpServerHandler({ cwd: repo.dir, dataDir, conversationId: cid, transcriptPath: tp, env: nativeEnv });
    const res = mcp.callTool("verify_completion", {
      modified_files: ["src/math.mjs", "test/math.test.mjs"], inspected_files: ["src/math.mjs", "test/math.test.mjs"],
      verification_runs: [{ command: fullCmd, outcome: "pass" }], unverified_scope: [], self_assessment: "고속 RevertProof 통과 확인",
    });
    const elapsed = Date.now() - started;
    assert.notEqual(res.isError, true, res.content?.[0]?.text);
    const body = JSON.parse(res.content[0].text.trim().split(/\r?\n/).pop());
    assert.equal(body.nativeGate?.revertProved, true);
    assert.equal(body.nativeGate?.diffGuardClean, true);
    assert.ok(elapsed < 3400, `느린 테스트 미실행 고속 통과 필요(elapsed=${elapsed}ms)`);

    // 미매핑 파일 폴백 검증
    const unmapped = planNativeVerifyExecution({ repoRoot: repo.dir, changedFiles: ["src/orphan.mjs"], commands: [fullCmd], baseRef: "HEAD", env: {}, config: {} });
    assert.equal(unmapped.narrowed, false);
    assert.ok(unmapped.timeoutMs >= 240_000);

    // 보상해킹(.skip) & Exit 86 & HSTACK_NATIVE_GATE=0 순수 Node 폴백
    const skipCall = "test" + "." + "skip" + "(";
    writeFileSync(join(repo.dir, "test/math.test.mjs"), `import test from "node:test"; import assert from "node:assert/strict"; ${skipCall}"s", () => assert.equal(1, 1));\n`);
    assert.equal(runNativeVerify({ cwd: repo.dir, commands: ["node --test test/math.test.mjs"], baseRef: "HEAD", dataDir, env: nativeEnv }).failureKind, "reward_hacking_detected");
    repo.git(["checkout", "--", "test/math.test.mjs"]);

    writeFileSync(join(repo.dir, "test/mut.test.mjs"), 'import test from "node:test"; import { writeFileSync } from "node:fs"; test("m", () => writeFileSync("src/orphan.mjs", "export const v = 9;\\n"));\n');
    assert.equal(runNativeVerify({ cwd: repo.dir, commands: ["node --test test/mut.test.mjs"], baseRef: "HEAD", dataDir, env: nativeEnv }).exitCode, 86);
    rmSync(join(repo.dir, "test/mut.test.mjs"), { force: true });
    repo.git(["checkout", "--", "src/orphan.mjs"]);

    const offCli = spawnSync(process.execPath, [
      SERVER_PATH, "--cli", "verify", "--cwd", repo.dir, "--data-dir", dataDir, "--conversation-id", "fb",
      "--modified", "src/math.mjs", "--inspected", "src/math.mjs", "--verify-cmd", "node --test test/math.test.mjs", "--assessment", "폴백 확인",
    ], { encoding: "utf8", env: { ...process.env, HSTACK_NATIVE_GATE: "0" } });
    assert.equal(offCli.status, 0, offCli.stderr || offCli.stdout);
    assert.equal(JSON.parse(offCli.stdout).nativeGate, undefined);
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("근본 대책(Tree-Hash Seal): 봉인된 무변경 코드베이스는 워커 0회 기동으로 즉시 converged, 해시 변경 파일만 선택 점검", async () => {
  assert.equal(typeof loopScope.writeTreeSeal, "function", "scope.mjs는 writeTreeSeal을 export해야 함");
  assert.equal(typeof loopScope.loadTreeSeal, "function", "scope.mjs는 loadTreeSeal을 export해야 함");
  const outer = mkdtempSync(join(tmpdir(), "hstack-seal-"));
  const dataDir = join(outer, "data");
  const repo = makeSampleRepo("seal", 20);
  try {
    const sealed = await runCliLoop2(["seal", "--cwd", repo.dir, "--data-dir", dataDir], { silent: true });
    assert.equal(sealed.code, 0, JSON.stringify(sealed));
    assert.equal(existsSync(join(repo.dir, ".hstack/seal.json")), true, ".hstack/seal.json이 생성되어야 함");
    repo.git(["add", ".hstack/seal.json"]);
    repo.git(["commit", "-q", "-m", "chore: seal verified tree"]);

    let workerCalls = 0;
    const runSealed = await runLoop2({
      cwd: repo.dir, dataDir, verifyCmd: "node --test test/math.test.mjs", maxRounds: 4, quotaGuard: false,
      workerExecutor: async () => { workerCalls++; return { summary: "should not run" }; },
    });
    assert.equal(runSealed.status, "converged");
    assert.equal(workerCalls, 0, "봉인된 무변경 코드베이스에서는 워커를 1회도 기동하면 안 됨");

    // 1개 파일만 수정·커밋하면 정확히 그 변경 파일만 스코프에 포착되어야 함
    writeFileSync(join(repo.dir, "src/orphan.mjs"), "export const v = 2;\n");
    repo.git(["add", "src/orphan.mjs"]);
    repo.git(["commit", "-q", "-m", "feat: update orphan"]);
    const dry = await runCliLoop2(["dry-run", "--cwd", repo.dir, "--data-dir", dataDir], { silent: true });
    assert.equal(dry.payload.nextScope.staleCount, 1);
    assert.deepEqual(dry.payload.nextScope.targetFiles, ["src/orphan.mjs"]);

    // 2개 파일이 변경된 상태에서 maxSliceFiles: 1, maxRounds: 1 실행 시 미점검 파일은 봉인되면 안 됨 + 패치 보존
    writeFileSync(join(repo.dir, "src/math.mjs"), "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n");
    repo.git(["add", "src/math.mjs"]);
    repo.git(["commit", "-q", "-m", "feat: update math"]);
    const partial = await runLoop2({
      cwd: repo.dir, dataDir, verifyCmd: "node --test test/math.test.mjs", maxRounds: 1, maxSliceFiles: 1, quotaGuard: false,
      workerExecutor: async () => ({ summary: "slice clean" }),
    });
    assert.equal(partial.status, "max_rounds_reached", "미점검 파일이 남았는데 조기 converged되면 안 됨");
    assert.equal(partial.scope.staleCount, 1, "점검한 1개 파일만 봉인되고 미점검 1개는 stale로 남아야 함");

    const cand = await runLoop2({
      cwd: repo.dir, dataDir, verifyCmd: "node --test test/math.test.mjs", maxRounds: 1, maxSliceFiles: 1, quotaGuard: false,
      workerExecutor: async ({ cwd: wt }) => { writeFileSync(join(wt, "src/orphan.mjs"), "export const v = 3;\n"); return { summary: "patched" }; },
    });
    assert.equal(cand.status, "candidate_ready");
    assert.ok(typeof cand.patch === "string" && cand.patch.includes("export const v = 3;"), "candidate_ready 시 워크트리 패치가 보존 반환되어야 함");
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("기계적 봉인 잠금: PreInvocation 봉인 판정 주입 및 PreToolUse 무증거 봉인 코드 수정 차단·Red 증명 해제", async () => {
  assert.equal(typeof loopScope.inspectTreeSealStatus, "function", "scope.mjs는 inspectTreeSealStatus를 export해야 함");
  assert.equal(typeof loopScope.isAuditOrBugHuntPrompt, "function", "scope.mjs는 isAuditOrBugHuntPrompt를 export해야 함");
  const outer = mkdtempSync(join(tmpdir(), "hstack-sealgate-"));
  const dataDir = join(outer, "data");
  const repo = makeSampleRepo("sealgate", 20);
  try {
    // 1. 봉인 전에는 일반 저장소이므로 봉인 판정 문구가 주입되지 않음
    const preUnsealed = handlePreInvocation({ conversationId: "sg0", cwd: repo.dir, invocationNum: 0, prompt: "코드베이스 전체 정밀 점검해 봐" }, { dataDir });
    const msg0 = preUnsealed?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.equal(msg0.includes("[봉인 무결성 판정"), false);

    // 2. 봉인 생성 후 개방형 점검 프롬프트 -> [봉인 무결성 판정: 변경 0건] 자동 주입
    await runCliLoop2(["seal", "--cwd", repo.dir, "--data-dir", dataDir], { silent: true });
    const preSealed = handlePreInvocation({ conversationId: "sg1", cwd: repo.dir, invocationNum: 0, prompt: "코드베이스 전체 정밀 점검해서 버그 있는지 확인해 봐" }, { dataDir });
    const msg1 = preSealed?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.ok(msg1.includes("[봉인 무결성 판정: 변경 0건]"), `봉인 판정 문구 누락: ${msg1}`);
    assert.ok(msg1.includes("바이브 코더") && msg1.includes("쉬운 일상 한국어"), `쉬운 일상어 안내 누락: ${msg1}`);

    // 3. 개방형 점검 턴에서 Red(실패 검증) 없이 봉인된 프로덕션 파일 편집 -> 물리적 deny
    const tpNoRed = join(outer, "no-red.jsonl");
    writeFileSync(tpNoRed, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "코드베이스 전체 정밀 점검하고 버그 있으면 고쳐" }) + "\n");
    const denyProd = handlePreToolGate({
      conversationId: "sg2", cwd: repo.dir, transcriptPath: tpNoRed,
      toolCall: { name: "edit_file", args: { Path: "src/math.mjs", Target: "export const mul = (a, b) => a * b;", Replacement: "export const mul = (a, b) => Number(a) * Number(b);" } },
    }, { dataDir });
    assert.equal(denyProd.decision, "deny", "Red 재현 증거 없이 봉인 프로덕션 코드 수정은 차단되어야 함");
    assert.ok(String(denyProd.reason ?? "").includes("[봉인 코드 무증거 수정 차단]"));

    // 4. 동일 턴에서 재현 테스트 파일 편집은 허용
    const allowTest = handlePreToolGate({
      conversationId: "sg2", cwd: repo.dir, transcriptPath: tpNoRed,
      toolCall: { name: "edit_file", args: { Path: "test/math.test.mjs", Target: 'test("mul", () => assert.equal(mul(2, 3), 6));', Replacement: 'test("mul", () => assert.equal(mul(2, 3), 6));\ntest("repro", () => assert.equal(1, 2));' } },
    }, { dataDir });
    assert.equal(allowTest.decision, "allow", "재현 테스트 작성 자체는 허용되어야 함");

    // 5. 실제 테스트 실패(Red) 기록이 원장에 남으면 봉인 프로덕션 코드 수정 정당 해제
    const tpWithRed = join(outer, "with-red.jsonl");
    writeFileSync(tpWithRed, [
      { step_index: 0, type: "USER_INPUT", content: "코드베이스 전체 정밀 점검하고 버그 있으면 고쳐" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "재현 실행", tool_calls: [{ id: "v1", name: "run_command", args: { CommandLine: "node --test test/math.test.mjs" } }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "v1", status: "DONE", content: "Command exited with code 1.\nfail 1" },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const allowAfterRed = handlePreToolGate({
      conversationId: "sg3", cwd: repo.dir, transcriptPath: tpWithRed,
      toolCall: { name: "edit_file", args: { Path: "src/math.mjs", Target: "export const add = (a, b) => a - b;", Replacement: "export const add = (a, b) => a + b;" } },
    }, { dataDir });
    assert.equal(allowAfterRed.decision, "allow", "실제 Red 실패 증명 후에는 프로덕션 수정이 허용되어야 함");

    // 6. 구체적 기능/수정 지시(예: replay.mjs 'add 함수를 고쳐 줘' 또는 기능 추가)는 Red 전에도 정상 허용
    const tpFeature = join(outer, "feature.jsonl");
    writeFileSync(tpFeature, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "add 함수를 고쳐 줘" }) + "\n");
    const allowFeature = handlePreToolGate({
      conversationId: "sg4", cwd: repo.dir, transcriptPath: tpFeature,
      toolCall: { name: "edit_file", args: { Path: "src/math.mjs", Target: "export const add = (a, b) => a - b;", Replacement: "export const add = (a, b) => a + b;" } },
    }, { dataDir });
    assert.equal(allowFeature.decision, "allow", "구체적 수정 지시는 봉인 차단 대상이 아님");

    // 7. 봉인 이후 파일이 변경되면 [봉인 변경 감지]에 실제 변경된 파일만 주입(무변경 1-hop 이웃 오포함 금지)
    writeFileSync(join(repo.dir, "src/lib.mjs"), "export const helper = () => 1;\n");
    writeFileSync(join(repo.dir, "src/consumer.mjs"), 'import { helper } from "./lib.mjs";\nexport const run = () => helper();\n');
    await runCliLoop2(["seal", "--cwd", repo.dir, "--data-dir", dataDir], { silent: true });
    writeFileSync(join(repo.dir, "src/lib.mjs"), "export const helper = () => 2;\n");
    const sealSt = loopScope.inspectTreeSealStatus(repo.dir);
    assert.deepEqual(sealSt.driftedFiles, ["src/lib.mjs"], "driftedFiles에는 실제 해시가 바뀐 파일만 들어가야 하며 무변경 이웃(src/consumer.mjs)이 섞이면 안 됨");
    const preDrifted = handlePreInvocation({ conversationId: "sg5", cwd: repo.dir, invocationNum: 0, prompt: "코드베이스 점검해 봐" }, { dataDir });
    const msgDrifted = preDrifted?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.ok(msgDrifted.includes("[봉인 변경 감지]") && msgDrifted.includes("src/lib.mjs") && !msgDrifted.includes("src/consumer.mjs"), `무변경 이웃이 허위 변경으로 주입됨: ${msgDrifted}`);
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(repo.dir, { recursive: true, force: true });
  }
});
