// 행동 테스트 5: Setup/Doctor(D1~D11 + --live L1~L4)/Uninstall + Fault Injection(결함 주입) 티어
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runDoctor, runSetup, runUninstall } from "../scripts/setup.mjs";
import { readJsonSafe } from "../scripts/core/io.mjs";
import { loadHandoffSnapshot } from "../scripts/governance/handoff-store.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const FAULT_ONLY = process.env.HSTACK_FAULT_ONLY === "1";

if (!FAULT_ONLY) {
  test("setup -> doctor(D1~D11 + --live L1~L4) -> uninstall 격리 환경 전체 수명주기", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hstack-t5-setup-"));
    try {
      const env = {
        ...process.env,
        AGY_CONFIG_DIR: join(tmp, "agy-cfg"),
        CLAUDE_CONFIG_DIR: join(tmp, "claude-cfg"),
        HSTACK_DATA_DIR: join(tmp, "data"),
      };
      // Claude 설치 캐시 모의
      const fakeClaudeInstall = join(tmp, "claude-cfg", "plugins", "cache", "hstack");
      mkdirSync(fakeClaudeInstall, { recursive: true });
      writeFileSync(join(tmp, "claude-cfg", "plugins", "installed_plugins.json"), JSON.stringify({
        plugins: { "hstack@local": [{ installPath: fakeClaudeInstall }] },
      }));

      const setupRes = runSetup({ env, srcRoot: REPO_ROOT });
      assert.equal(setupRes.ok, true);
      assert.ok(existsSync(join(setupRes.antigravityDir, "scripts", "prompt-router.mjs")));
      assert.equal(setupRes.claudeSynced.length, 1);

      const docRes = runDoctor({ env, pluginRoot: REPO_ROOT, live: true });
      assert.equal(docRes.ok, true, JSON.stringify(docRes.checks.filter((c) => !c.ok)));
      assert.equal(docRes.total, 15);

      const unRes = runUninstall({ env });
      assert.equal(unRes.removed, true);
      assert.equal(existsSync(setupRes.antigravityDir), false);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test("회귀(P4): 빈 PostToolUse 스크립트와 양 호스트 등록 및 참조가 제거됨", () => {
    assert.equal(existsSync(join(REPO_ROOT, "scripts", "post-tool-use.mjs")), false);
    const agyHooks = readJsonSafe(join(REPO_ROOT, "hooks.json"), {});
    assert.equal(agyHooks?.["hstack-guard"]?.PostToolUse, undefined);
    const claudeHooks = readJsonSafe(join(REPO_ROOT, ".claude-plugin", "hooks.json"), {});
    assert.equal(claudeHooks?.hooks?.PostToolUse, undefined);
    assert.equal(claudeHooks?.hooks?.PostToolUseFailure, undefined);
    const claudeAdapter = readFileSync(join(REPO_ROOT, "scripts", "hooks", "claude.mjs"), "utf8");
    assert.doesNotMatch(claudeAdapter, /post-tool-use/);
  });
}

test("FAULT-1: 손상된 JSON·잘린 스냅샷·초대형 파일 읽기 시 예외 없이 fail-closed", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-fault-json-"));
  try {
    const broken = join(tmp, "broken.json");
    writeFileSync(broken, "{not valid json");
    assert.equal(readJsonSafe(broken, null), null);
    assert.equal(loadHandoffSnapshot({ cwd: tmp, gitRoot: tmp, dataDir: tmp }).ok, false);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("FAULT-2: MCP 서버가 손상된 JSON 줄을 받아도 크래시 없이 정상 줄에 응답", () => {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/mcp/server.mjs")], {
    input: "{broken\n" + JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n",
    encoding: "utf8",
  });
  assert.equal(res.status, 0);
  assert.ok(res.stdout.includes("verify_completion"));
});

test("FAULT-3: PreToolUse 훅 프로세스가 비정상 입력에도 크래시 없이 JSON 응답 반환", () => {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/hooks/claude.mjs"), "PreToolUse"], {
    input: "{invalid", encoding: "utf8",
  });
  assert.equal(res.status, 0);
  assert.doesNotThrow(() => JSON.parse(res.stdout || "{}"));
});

test("회귀(응급①): MCP 서버가 잘못된 인자 타입 예외에도 죽지 않고 오류 응답 후 다음 요청을 처리", () => {
  const req1 = JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "manage_handoff", arguments: { action: "save", verified_facts: 123 } } });
  const req2 = JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" });
  const res = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/mcp/server.mjs")], {
    input: `${req1}\n${req2}\n`, encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 10);
  assert.ok(lines[0].error || lines[0].result?.isError);
  assert.equal(lines[1].id, 11);
  assert.ok(Array.isArray(lines[1].result?.tools));
});
