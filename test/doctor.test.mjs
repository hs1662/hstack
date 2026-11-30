import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { normalizeHookEvent } from "../scripts/host/host-adapter.mjs";
import { formatHookResponse } from "../scripts/host/hook-response.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { main } from "../scripts/setup.mjs";
import { PROBES, runDoctor } from "../scripts/setup/probes.mjs";
import { createTempDir } from "./fixtures.mjs";

const nonce = "0123456789abcdef".repeat(2), prefix = "/ham-mode doctor-probe ";
function router(host) {
  const dataDir = createTempDir("hstack-doctor-router-"), dir = join(dataDir, "doctor");
  mkdirSync(dir);
  function route(prompt) {
    const raw = host === "claude-code" ? { hook_event_name: "UserPromptSubmit", session_id: "test", prompt }
      : { hookEventName: "PreInvocation", conversationId: "test", lastUserInput: prompt, invocationNum: 0 };
    const event = normalizeHookEvent(host, raw);
    const input = host === "claude-code" ? event : raw;
    const result = handlePreInvocation(JSON.stringify(input), { dataDir, skipAuditLog: true,
      governanceConfig: { autonomyMode: "off", hamMode: "explicit" } });
    return { raw, response: formatHookResponse(event, result) };
  }
  return { base: join(dir, nonce), dir, route };
}

for (const host of ["claude-code", "antigravity"]) {
  test(`F16 unarmed doctor prompt follows ordinary /ham-mode routing (${host})`, () => {
    const { route, base } = router(host);
    const ordinary = route("/ham-mode 일반 요청").response;
    assert.ok(ordinary.injectSteps?.length || ordinary.hookSpecificOutput?.additionalContext);
    assert.deepEqual(route(prefix + nonce).response, ordinary);
    assert.equal(existsSync(`${base}.out`), false);
  });

  test(`F16 armed nonce records the payload, blocks once and cannot replay (${host})`, () => {
    const { base, route } = router(host);
    writeFileSync(`${base}.arm`, "");
    const prompt = prefix + nonce, { raw, response } = route(prompt);
    if (host === "claude-code") assert.equal(response.decision, "block");
    else assert.equal(response.terminationBehavior, "terminate");
    assert.equal(existsSync(`${base}.arm`), false);
    const bytes = readFileSync(`${base}.out`), receipt = JSON.parse(bytes);
    assert.deepEqual(receipt.keys.slice().sort(), Object.keys(raw).sort());
    assert.equal(receipt.prompt, prompt);
    if (host === "antigravity") assert.equal(receipt.invocationNum, 0);
    assert.deepEqual(route(prompt).response, route("/ham-mode 일반 요청").response);
    assert.deepEqual(readFileSync(`${base}.out`), bytes);
  });
}

test("F16 malformed nonce or extra prompt text leaves even an existing arm untouched", () => {
  const { dir, route } = router("antigravity"), ordinary = route("/ham-mode 일반 요청").response;
  for (const [token, suffix] of [[nonce.toUpperCase(), ""], [nonce.slice(1), ""], [nonce + "0", ""], [nonce, " extra"]]) {
    const base = join(dir, token);
    writeFileSync(`${base}.arm`, "armed");
    assert.deepEqual(route(prefix + token + suffix).response, ordinary);
    assert.equal(readFileSync(`${base}.arm`, "utf8"), "armed");
    assert.equal(existsSync(`${base}.out`), false);
  }
});

const ids = (prefix, count) => Array.from({ length: count }, (_, i) => prefix + (i + 1));
function fixture() {
  const home = createTempDir("hstack-doctor-"), checkout = join(home, "checkout"), dataDir = join(home, "data");
  mkdirSync(join(checkout, "rules"), { recursive: true });
  writeFileSync(join(checkout, "rules/AGENTS.md"), "규칙\n");
  mkdirSync(dataDir);
  const calls = [], env = { HOME: home, TMPDIR: home, PATH: "", PLUGIN_DATA: dataDir, XDG_STATE_HOME: join(home, "state") };
  function exec(cmd, args) {
    calls.push([cmd, ...args]);
    let stdout = "{}";
    if (args[0] === "--version") stdout = "22.0.0";
    if (cmd === "claude" && args[0] === "plugin") stdout = JSON.stringify([{ id: "hstack@hstack-local", enabled: true, readFromFolder: checkout }]);
    if (cmd === "agy" && args[0] === "plugin") stdout = JSON.stringify([{ name: "hstack", enabled: true, path: checkout }]);
    if (cmd === "node" && args[0] === "--input-type=module") stdout = JSON.stringify(Array(2).fill("a".repeat(64)));
    return { code: 0, stdout, stderr: "", timedOut: false };
  }
  return { env, dataDir, checkout, calls, exec };
}

test("doctor registry covers D1–D11 and L1–L4; default mode never prompts a model", async () => {
  const defaults = ids("D", 11), live = ids("L", 4);
  assert.deepEqual(PROBES.filter(p => !p.live).map(p => p.id).sort(), [...defaults].sort());
  assert.deepEqual(PROBES.filter(p => p.live).map(p => p.id).sort(), [...live].sort());
  const f = fixture(), report = await runDoctor(f);
  assert.deepEqual(report.results.map(r => r.id).sort(), defaults.sort());
  const hostCalls = f.calls.filter(([cmd]) => ["claude", "agy"].includes(cmd));
  for (const cmd of ["claude", "agy"]) assert.ok(hostCalls.some(([name]) => name === cmd));
  for (const [, ...args] of hostCalls) assert.ok(["--version", "plugin list --json"].includes(args.join(" ")), args.join(" "));
});

test("unfinished doctor probe reports unknown without hiding a completed probe", { timeout: 2000 }, async () => {
  const probes = [{ id: "ready", run: () => ({ status: "pass", detail: "ok" }) }, { id: "stuck", run: () => new Promise(() => {}) }];
  const report = await runDoctor({ ...fixture(), probes, budgetMs: 1000, probeTimeoutMs: 50 });
  assert.equal(report.exitCode, 0);
  assert.deepEqual(Object.fromEntries(report.results.map(r => [r.id, r.status])), { ready: "pass", stuck: "unknown" });
});

test("doctor CLI returns 0/1, applies --strict and emits exactly one JSON line", async () => {
  const f = fixture();
  for (const [status, strict, expected] of [["pass", true, 0], ["fail", false, 1], ["unknown", false, 0], ["unknown", true, 1]]) {
    const probes = [{ id: "example", run: () => ({ status, detail: "first\nsecond" }) }];
    let output = "";
    const code = await main(["doctor", "--json", ...(strict ? ["--strict"] : [])], { ...f,
      runDoctor: opts => runDoctor({ ...opts, probes }), stdout: s => { output += s; } });
    assert.equal(code, expected);
    assert.match(output, /^[^\r\n]+\n$/);
    const report = JSON.parse(output);
    assert.equal(report.exitCode, expected);
    assert.equal(report.results[0].status, status);
    assert.equal(report.results[0].detail, "first\nsecond");
  }
});

const permission = (out) => out.hookSpecificOutput?.permissionDecision;

test("D6 unreadable PreToolUse input is denied while other events stay fail-open", () => {
  for (const stdin of ["{", "", "   ", "[]", "null", "not json"]) {
    assert.equal(permission(handleClaude(stdin, "PreToolUse")), "deny", JSON.stringify(stdin));
    for (const event of ["SessionStart", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "Stop"]) {
      assert.deepEqual(handleClaude(stdin, event), {}, `${event} ${JSON.stringify(stdin)}`);
    }
  }
  // A readable payload for another event is not this hook's call to refuse.
  assert.deepEqual(handleClaude(JSON.stringify({ hook_event_name: "Stop" }), "PreToolUse"), {});
});

test("D6 the PreToolUse hook CLI exits 0 with a deny decision on broken JSON", async () => {
  const script = fileURLToPath(new URL("../scripts/hooks/claude.mjs", import.meta.url));
  const result = await new Promise((resolve) => {
    const child = execFile(process.execPath, [script, "PreToolUse"], (error, stdout) => resolve({ code: error?.code ?? 0, stdout }));
    child.stdin.end("{");
  });
  assert.equal(result.code, 0);
  assert.equal(permission(JSON.parse(result.stdout)), "deny");
});

test("L2–L4 observer probes isolate from global user plugins via --setting-sources ''", async () => {
  const f = fixture();
  const l4 = PROBES.find(p => p.id === "L4");
  const observedArgs = [];
  const report = await runDoctor({
    ...f,
    live: true,
    probes: [l4],
    exec: (cmd, args) => {
      if (cmd === "claude") observedArgs.push(args);
      return { code: 0, stdout: "{}", stderr: "", timedOut: false };
    },
  });
  assert.equal(report.results.length, 1);
  assert.equal(observedArgs.length, 1);
  const idx = observedArgs[0].indexOf("--setting-sources");
  assert.ok(idx >= 0, "observer claude invocation must pass --setting-sources");
  assert.equal(observedArgs[0][idx + 1], "");
});

test("D3 arms the probe in Claude's plugin data directory derived from the installed plugin id", async () => {
  const f = fixture();
  const d3 = PROBES.find(p => p.id === "D3");
  let armedClaudeDataDir = null;
  const report = await runDoctor({
    ...f,
    live: true,
    probes: [d3],
    exec: (cmd, args, opts) => {
      if (cmd === "claude" && args[0] === "plugin") {
        return { code: 0, stdout: JSON.stringify([{ id: "hstack@hstack-local", enabled: true, readFromFolder: f.checkout }]), stderr: "", timedOut: false };
      }
      if (cmd === "claude" && args[0] === "-p") {
        armedClaudeDataDir = opts.env?.CLAUDE_PLUGIN_DATA ?? null;
        return { code: 0, stdout: JSON.stringify({ total_cost_usd: 0 }), stderr: "", timedOut: false };
      }
      return f.exec(cmd, args);
    },
  });
  assert.equal(report.results.length, 1);
  assert.equal(armedClaudeDataDir, join(f.env.HOME, ".claude", "plugins", "data", "hstack-hstack-local"));
});
