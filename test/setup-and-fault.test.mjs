// Setup / Doctor(정적 12건 · --live 17건 · nativeDoctor · ulwDoctor) / Uninstall 및 장애 주입(fault) 검증
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runDoctor, runSetup, runUninstall } from "../scripts/setup.mjs";
import { readJsonSafe, sha256, withFileLock } from "../scripts/core/io.mjs";
import { runStorageGc } from "../scripts/governance/tree-receipt.mjs";
import { handleStop } from "../scripts/stop.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("Setup / Doctor(12건 · --live 17건 · nativeDoctor · ulwDoctor) / Uninstall 종단 계약", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-setup-"));
  const env = {
    ...process.env,
    AGY_CONFIG_DIR: join(tmp, "agy"),
    CLAUDE_CONFIG_DIR: join(tmp, "claude"),
    HSTACK_DATA_DIR: join(tmp, "data"),
  };
  try {
    const setupRes = runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(setupRes.ok, true);
    assert.equal(existsSync(join(setupRes.antigravityDir, "plugin.json")), true);
    assert.equal(existsSync(join(setupRes.antigravityDir, "skills/ham-mode/SKILL.md")), true);
    assert.equal(existsSync(join(setupRes.antigravityDir, "skills/squad/SKILL.md")), true);
    assert.equal(existsSync(join(setupRes.antigravityDir, "skills/preflight/SKILL.md")), false);
    assert.equal(existsSync(join(setupRes.antigravityDir, "skills/handoff/SKILL.md")), false);
    assert.equal(existsSync(join(setupRes.antigravityDir, "skills/loop2/SKILL.md")), false);
    assert.equal(existsSync(join(setupRes.antigravityDir, "agents/ham-agent.md")), true);
    assert.equal(existsSync(join(setupRes.antigravityDir, "agents/ham-auditor.md")), true);
    assert.equal(existsSync(join(setupRes.antigravityDir, "agents/ham-challenger.md")), true);
    assert.equal(existsSync(join(setupRes.antigravityDir, "agents/hstack-auditor.md")), false);
    assert.equal(existsSync(join(setupRes.antigravityDir, "agents/hstack-challenger.md")), false);
    assert.equal(existsSync(join(setupRes.antigravityDir, "agents/hstack-worker.md")), false);

    const docStatic = runDoctor({ env, pluginRoot: REPO_ROOT, live: false });
    assert.equal(docStatic.ok, true, JSON.stringify(docStatic.checks.filter((c) => !c.ok)));
    assert.equal(docStatic.total, 12);
    assert.equal(docStatic.passed, 12);
    assert.equal(docStatic.ulwDoctor?.ok, true);

    const docLive = runDoctor({ env, pluginRoot: REPO_ROOT, live: true });
    assert.equal(docLive.ok, true, JSON.stringify(docLive.checks.filter((c) => !c.ok)));
    assert.equal(docLive.total, 17);
    assert.equal(docLive.passed, 17);
    assert.equal(docLive.nativeDoctor?.passed, true);
    assert.equal(docLive.ulwDoctor?.ok, true);

    const un = runUninstall({ env, pluginRoot: REPO_ROOT });
    assert.equal(un.ok, true);
    assert.equal(un.removed, true);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("장애 주입(fault): 심링크 설치 차단, 손상 JSON 복원, 죽은 PID 잠금 회수, GC 핀 보호", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-fault-"));
  try {
    // 1. 설치 대상이 심링크이면 거부
    const victim = join(tmp, "victim");
    const agyCfg = join(tmp, "agy");
    mkdirSync(victim, { recursive: true });
    mkdirSync(join(agyCfg, "plugins"), { recursive: true });
    symlinkSync(victim, join(agyCfg, "plugins", "hstack"));
    assert.throws(() => runSetup({ env: { ...process.env, AGY_CONFIG_DIR: agyCfg, HSTACK_DATA_DIR: join(tmp, "d") }, srcRoot: REPO_ROOT }));

    // 2. 손상 JSON 안전 폴백 및 죽은 PID 스탈 잠금 자동 회수
    const badJson = join(tmp, "bad.json");
    writeFileSync(badJson, "{broken json");
    assert.equal(readJsonSafe(badJson, "fallback"), "fallback");

    const lockDir = join(tmp, "stale.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: 99999999, lockToken: "dead", acquiredAtMs: 1 }));
    assert.equal(withFileLock(lockDir, () => "recovered", { staleMs: 100 }), "recovered");

    // 3. GC가 핀 고정 핸드오프와 심링크 외부 대상을 절대 지우지 않음
    const dataDir = join(tmp, "gc-data");
    const pinDir = join(dataDir, "handoffs", "ws1");
    mkdirSync(pinDir, { recursive: true });
    const pinFile = join(pinDir, "hs-pin.json");
    writeFileSync(pinFile, JSON.stringify({ snapshotId: "hs-pin", pinned: true }));
    const gcRes = runStorageGc({ dataDir });
    assert.equal(gcRes.ok, true);
    assert.equal(existsSync(pinFile), true);

    // 3b. GC는 오래된 orphan git-objects/verify-trees/worker-receipts를 회수하되 activeBaselineKey는 보존
    const activeCid = "active-session", staleCid = "stale-session";
    const activeSha = sha256(activeCid), staleSha = sha256(staleCid);
    const oldMs = Date.now() - 72 * 3600 * 1000;
    const oldSec = Math.floor(oldMs / 1000);
    for (const [sub, name, isDir] of [
      ["git-objects", activeSha, true], ["git-objects", staleSha, true],
      ["verify-trees", `${activeSha}.json`, false], ["verify-trees", `${staleSha}.json`, false],
      ["worker-receipts", activeSha, true], ["worker-receipts", staleSha, true],
    ]) {
      const target = join(dataDir, sub, name);
      if (isDir) mkdirSync(target, { recursive: true });
      else { mkdirSync(join(dataDir, sub), { recursive: true }); writeFileSync(target, "{}"); }
      utimesSync(target, oldSec, oldSec);
    }
    const gcOrphan = runStorageGc({ dataDir, activeBaselineKey: activeCid });
    assert.equal(gcOrphan.ok, true);
    assert.equal(existsSync(join(dataDir, "git-objects", staleSha)), false, "오래된 orphan git-objects 회수 필수");
    assert.equal(existsSync(join(dataDir, "verify-trees", `${staleSha}.json`)), false, "오래된 orphan verify-trees 회수 필수");
    assert.equal(existsSync(join(dataDir, "worker-receipts", staleSha)), false, "오래된 orphan worker-receipts 회수 필수");
    assert.equal(existsSync(join(dataDir, "git-objects", activeSha)), true, "activeBaselineKey git-objects 보존 필수");
    assert.equal(existsSync(join(dataDir, "verify-trees", `${activeSha}.json`)), true, "activeBaselineKey verify-trees 보존 필수");
    assert.equal(existsSync(join(dataDir, "worker-receipts", activeSha)), true, "activeBaselineKey worker-receipts 보존 필수");

    // 4. 비정상 입력에도 Stop 훅은 크래시 없이 안전 응답
    const stopRes = handleStop({ conversationId: "missing", cwd: join(tmp, "no-such-dir") }, { dataDir });
    assert.equal(typeof stopRes, "object");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
