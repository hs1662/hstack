// 정예 행동 테스트 4: HAM(plan/pin/converge/cross-audit/receipt) + Graph CLI(22개 커맨드·종료코드·CAS·워크트리 통합)
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeTurnReceipt, decideTier, detectHamTrigger, parseQuark, runHamPlan } from "../scripts/ham/plan.mjs";
import { runCrossAudit } from "../scripts/ham/cross-audit.mjs";
import { factDigest, reduceFacts } from "../scripts/graph/reducer.mjs";
import { COMMANDS, executeGraphCommand, EXIT } from "../scripts/graph/cli.mjs";

function makeGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `hstack-t4-${prefix}-`));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/a.mjs"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("HAM 트리거, Quark 검증(순환·writeScope 충돌·oracleScope 필수), 티어 결정, plan/pin/converge 및 cross-audit", () => {
  assert.equal(detectHamTrigger("/ham-mode 서버 점검"), true);
  assert.equal(detectHamTrigger("ham으로 해줘"), true);
  assert.equal(detectHamTrigger("일반 질문입니다"), false);

  // 순환 의존성 차단
  const cyc = parseQuark({
    goal: "순환 테스트",
    units: [
      { id: "a", writeScope: ["src/a.mjs"], dependsOn: ["b"] },
      { id: "b", writeScope: ["src/b.mjs"], dependsOn: ["a"] },
    ],
  });
  assert.equal(cyc.ok, false);
  assert.equal(cyc.code, "ERR_HAM_DEP_CYCLE");

  // 병렬 단위 writeScope 겹침 차단
  const overlap = parseQuark({
    goal: "충돌 테스트",
    units: [
      { id: "u1", writeScope: ["src/a.mjs"] },
      { id: "u2", writeScope: ["src/a.mjs"] },
    ],
  });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.code, "ERR_HAM_SCOPE_OVERLAP");

  // 정상 plan -> pin -> converge -> cross-audit -> receipt
  const repo = makeGitRepo("ham");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-t4-hamdata-"));
  try {
    const q = {
      goal: "두 모듈 동시 개선",
      units: [
        { id: "core", writeScope: ["src/a.mjs"], gateArgv: ["node", "--test"], oracleScope: ["test/a.test.mjs"], expect: "red" },
        { id: "util", writeScope: ["src/b.mjs"], dependsOn: ["core"] },
      ],
      signals: { publicApi: true },
    };
    assert.equal(decideTier(parseQuark(q).quark), "T3");
    const planned = runHamPlan({ action: "plan", quark: q, cwd: repo, dataDir });
    assert.equal(planned.ok, true);
    assert.equal(planned.tier, "T3");

    // pin 없이 converge하면 repair 판정
    const c1 = runHamPlan({ action: "converge", runId: planned.runId, cwd: repo, dataDir });
    assert.equal(c1.verdict, "repair");

    // pin 후 converge하면 land 판정
    const pinned = runHamPlan({ action: "pin", cwd: repo, dataDir });
    assert.deepEqual(pinned.pinned, ["core"]);
    const c2 = runHamPlan({ action: "converge", runId: planned.runId, cwd: repo, dataDir });
    assert.equal(c2.verdict, "land");

    // cross-audit 범위 내/외 판정
    writeFileSync(join(repo, "src/a.mjs"), "export const a = 2;\n");
    assert.equal(runCrossAudit({ cwd: repo, dataDir }).ok, true);
    writeFileSync(join(repo, "src/outside.mjs"), "export const z = 1;\n");
    assert.equal(runCrossAudit({ cwd: repo, dataDir }).ok, false);

    // HSTACK-RECEIPT v1 생성
    const rc = computeTurnReceipt({ ledger: { lastGatePassed: true }, cwd: repo, dataDir });
    assert.match(rc.line, /^\[HSTACK-RECEIPT v1\]/);
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); }
});

test("Graph reducer 결정적 factDigest 및 Graph CLI 22개 커맨드 생명주기·CAS·워크트리 통합", () => {
  assert.equal(COMMANDS.length, 22);
  const f1 = { taskId: "t1", claim: "확인됨", status: "verified", evidence: [{ path: "b.mjs", startLine: 2 }, { path: "a.mjs", startLine: 1 }] };
  const f2 = { taskId: "t1", claim: "확인됨", status: "verified", evidence: [{ path: "a.mjs", startLine: 1 }, { path: "b.mjs", startLine: 2 }] };
  assert.equal(factDigest(f1), factDigest(f2));
  assert.equal(reduceFacts([f1, f2]).count, 1);

  const repo = makeGitRepo("graph");
  const root = join(repo, ".graph");
  try {
    const run = (argv) => executeGraphCommand([...argv, "--root", root], { probeFs: () => "ext4" });
    assert.equal(run(["init"]).exitCode, EXIT.OK);
    const spec = JSON.stringify({
      repo, tasks: [
        { id: "t1", prompt: "1번", writeScope: ["src/a.mjs"] },
        { id: "t2", prompt: "2번", dependsOn: ["t1"] },
      ],
    });
    const cr = run(["create", "r1", "--json", spec]);
    assert.equal(cr.exitCode, EXIT.OK);
    assert.equal(run(["list"]).runs.length, 1);

    // 잘못된 CAS 버전 충돌 (49)
    assert.equal(run(["claim", "--run", "r1", "--version", "999"]).exitCode, EXIT.CONFLICT);

    // claim -> heartbeat -> commit -> 의존성 해제 후 t2 claim/commit -> reduce -> land -> release
    const cl1 = run(["claim", "--run", "r1", "--worker", "w1"]);
    assert.equal(cl1.taskId, "t1");
    assert.equal(run(["heartbeat", "--run", "r1", "--task", "t1", "--token", cl1.leaseToken]).exitCode, EXIT.OK);
    const commit1 = run(["commit", "--run", "r1", "--task", "t1", "--token", cl1.leaseToken, "--json", JSON.stringify({ facts: [f1] })]);
    assert.equal(commit1.exitCode, EXIT.OK);

    const cl2 = run(["claim", "--run", "r1", "--worker", "w2", "--ttl", "1"]);
    assert.equal(cl2.taskId, "t2");
    assert.equal(run(["recover", "--run", "r1"]).reclaimed.includes("t2"), true);
    const cl2b = run(["claim", "--run", "r1", "--worker", "w2"]);
    assert.equal(run(["commit", "--run", "r1", "--task", "t2", "--token", cl2b.leaseToken]).runStatus, "completed");

    assert.equal(run(["reduce", "--run", "r1"]).count, 1);
    assert.equal(run(["inject-repair", "--run", "r1", "--json", JSON.stringify({ task: { id: "rep1", prompt: "수리" } })]).exitCode, EXIT.OK);
    assert.equal(run(["fail", "--run", "r1", "--task", "rep1", "--reason", "boom"]).exitCode, EXIT.OK);
    assert.equal(run(["bisect", "--run", "r1"]).suspectTaskId, "rep1");
    assert.equal(run(["land", "--run", "r1", "--repo", repo]).exitCode, EXIT.OK);
    assert.equal(run(["release", "--run", "r1"]).released, true);
    assert.equal(run(["unknown-cmd"]).exitCode, EXIT.USAGE);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
