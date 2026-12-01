import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertLocalFs } from "../graph/fs-guard.mjs";
import { HAM_EXPLICIT_MESSAGE, HAM_NATURAL_MESSAGE, KOREAN_THINKING_ANCHOR_MESSAGE, PROACTIVE_OFFLOAD_SYSTEM_MESSAGE, PROMPT_ROUTE_SYSTEM_MESSAGE,
  INJECT_STEP_BUDGET_BYTES, INJECT_TURN_BUDGET_BYTES } from "../governance/constants.mjs";
import { isHostGeneratedPrompt } from "../host/claude-transcript.mjs";
import { detectHost, resolveClaudeConfigDir, resolveHostPaths } from "../host/host-adapter.mjs";

const pass = detail => ({ status: "pass", detail });
const fail = detail => ({ status: "fail", detail });
const unknown = detail => ({ status: "unknown", detail });
const timeout = () => new Error("탐침 시간 초과");
const root = fileURLToPath(new URL("../../", import.meta.url));

export function defaultExec(cmd, args, { timeoutMs = 8000, input, env, cwd, signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const grouped = process.platform !== "win32";
    const child = spawn(cmd, args, { env, cwd, detached: grouped, stdio: "pipe", shell: false });
    let timedOut = false, overflow = false, size = 0;
    const stdout = [], stderr = [];
    function kill() {
      if (!child.pid) return;
      try { if (grouped) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch (err) {
        if (err.code !== "ESRCH") reject(err);
      }
    }
    const stop = () => { timedOut = true; kill(); };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      stream.on("data", chunk => {
        size += chunk.length;
        if (size <= 4 * 1024 * 1024) chunks.push(chunk);
        else if (!overflow) { overflow = true; kill(); }
      });
    }
    child.stdin.on("error", err => { if (err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") reject(err); });
    child.on("error", err => stderr.push(Buffer.from(err.message)));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (overflow) return reject(new Error("명령 출력 크기 초과"));
      resolve({ code: child.pid ? code : null, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), timedOut });
    });
    child.stdin.end(input);
  });
}

async function command(ctx, cmd, args, options = {}) {
  const res = await ctx.exec(cmd, args, { env: ctx.env, cwd: ctx.checkout, timeoutMs: ctx.timeoutMs, ...options });
  if (res.timedOut) throw timeout();
  return res;
}
const versions = { claude: "2.1.332", agy: "1.5.20", node: "22.23.5", git: "2.43.0" };
function compareVersion(a, b) {
  const v = a.split(".").map(Number), w = b.split(".").map(Number);
  return v[0] - w[0] || v[1] - w[1] || v[2] - w[2];
}
async function D1(ctx) {
  const checks = await Promise.all(Object.entries(versions).map(async ([cmd, reference]) => {
    const r = await command(ctx, cmd, ["--version"]);
    const parsed = /\b(?:v)?(\d+\.\d+\.\d+)([-+][0-9A-Za-z.-]+)?\b/.exec(r.stdout);
    if (r.code !== 0) return (cmd === "node" || cmd === "git" ? fail : unknown)(`${cmd} 버전 확인 불가`);
    if (!parsed) return unknown(`${cmd} 버전 형식 미확인`);
    const base = parsed[1], suffix = parsed[2] ?? "", ver = base + suffix;
    const compare = ref => compareVersion(base, ref) || (suffix.startsWith("-") ? -1 : 0);
    // The RFC measured two hosts but did not specify their minimum supported releases.
    const floor = { node: "18.0.0", git: "2.38.0" }[cmd];
    const report = floor && compare(floor) < 0 ? fail(`${cmd} ${ver} (최소 ${floor})`)
      : !floor && compare(reference) < 0 ? unknown(`${cmd} ${ver} (실측 ${reference} 이전, 최소판 미지정)`)
      : pass(`${cmd} ${ver}`);
    return { ...report, changed: ver !== reference };
  }));
  return { status: checks.some(x => x.status === "fail") ? "fail" : checks.some(x => x.status === "unknown") ? "unknown" : "pass",
    detail: checks.map(x => x.detail).join("; "), ...(checks.some(x => x.changed) ? { changed: true } : {}) };
}

async function claudePlugin(ctx) {
  const r = await command(ctx, "claude", ["plugin", "list", "--json"]);
  if (r.code !== 0) return null;
  const entries = JSON.parse(r.stdout).filter(entry => entry?.id?.split("@")[0] === "hstack");
  if (entries.length > 1) return null;
  // installPath can point at a stale cache even when readFromFolder names the active checkout.
  return { enabled: entries[0]?.enabled === true, path: entries[0]?.readFromFolder, id: entries[0]?.id ?? null };
}

// The install ledger and doctor must agree on exactly which bytes identify a copy.
// Isolate the walk so timing out also stops its filesystem reads on a large checkout.
const hashProgram = `import { pluginDigest } from ${JSON.stringify(new URL("../setup.mjs", import.meta.url).href)};
console.log(JSON.stringify(await Promise.all(process.argv.slice(1).map(p => pluginDigest(p)))));`;
async function agyPlugin(ctx) {
  const r = await command(ctx, "agy", ["plugin", "list", "--json"]);
  if (r.code !== 0) return null;
  const entries = JSON.parse(r.stdout).filter(entry => entry?.name === "hstack");
  if (entries.length > 1) return null;
  const entry = entries[0];
  if (entry?.enabled !== true) return { enabled: false };
  if (!entry.path || !isAbsolute(entry.path)) return null;
  const hash = await command(ctx, "node", ["--input-type=module", "-e", hashProgram, "--", entry.path, ctx.checkout]);
  if (hash.code !== 0) return null;
  const pair = JSON.parse(hash.stdout);
  if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(h => typeof h === "string" && /^[a-f0-9]{64}$/.test(h))) return null;
  return { enabled: true, matches: pair[0] === pair[1] };
}
async function D2(ctx) {
  const [c, a] = await Promise.all([claudePlugin(ctx), agyPlugin(ctx)]);
  if (c && !c.enabled) return fail("Claude hstack이 등록 또는 활성화되지 않았습니다.");
  if (a && !a.enabled) return fail("agy hstack이 등록 또는 활성화되지 않았습니다.");
  if (a && !a.matches) return fail("agy 설치본과 체크아웃의 내용 해시가 다릅니다.");
  return c && a ? pass("양쪽 enabled, agy 설치본 내용 일치") : unknown("플러그인 목록 또는 설치 경로를 확인하지 못했습니다.");
}

const claudeKeys = ["cwd", "hook_event_name", "permission_mode", "prompt", "prompt_id", "session_id", "transcript_path"];
async function armedHost(ctx, host, probeDataDir = ctx.dataDir) {
  const dir = join(probeDataDir, "doctor"), nonce = randomBytes(16).toString("hex"), base = join(dir, nonce);
  const prompt = `/ham-mode doctor-probe ${nonce}`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(`${base}.arm`, "", { flag: "wx", mode: 0o600 });
  try {
    const args = host === "claude" ? ["-p", prompt, "--output-format", "json", "--no-session-persistence", "--tools", ""]
      : ["-p", prompt, "--output-format", "json"];
    const r = await command(ctx, host, args, { env: { ...ctx.env, PLUGIN_DATA: probeDataDir, CLAUDE_PLUGIN_DATA: probeDataDir } });
    let receipt;
    try { receipt = JSON.parse(await readFile(`${base}.out`, "utf8")); } catch (err) {
      if (err.code === "ENOENT") return fail(`${host}: 훅 도달 기록이 없습니다 (종료 ${r.code}).`);
      throw err;
    }
    if (await lstat(`${base}.arm`).then(() => true, err => { if (err.code === "ENOENT") return false; throw err; })) return fail("훅이 무장을 해제하지 않았습니다.");
    if (receipt.prompt !== prompt || !Array.isArray(receipt.keys)) return fail("프롬프트 또는 페이로드 형식 불일치");
    if (host === "agy") return receipt.keys.includes("lastUserInput") && receipt.keys.includes("invocationNum") && receipt.invocationNum === 0
      ? pass("lastUserInput 일치, invocationNum 0") : fail("agy 페이로드 불일치");
    if (JSON.stringify([...receipt.keys].sort()) !== JSON.stringify(claudeKeys)) return fail("Claude 페이로드 키 집합 불일치");
    return JSON.parse(r.stdout).total_cost_usd === 0 ? pass("키 집합·prompt 일치, 비용 0") : fail("비용 0을 확인하지 못했습니다.");
  } finally {
    await Promise.all(["arm", "out"].map(ext => rm(`${base}.${ext}`, { force: true })));
  }
}
// Installation alone cannot guarantee an on-time, successful hook response: the router fails open.
async function D3(ctx) {
  if (!ctx.live) return unknown("훅 미실행 시 모델에 도달할 수 있어 --live가 필요합니다.");
  const c = await claudePlugin(ctx);
  if (!c?.enabled || !c.path || !isAbsolute(c.path) || await realpath(c.path) !== await realpath(ctx.checkout)) return unknown("Claude enabled 및 체크아웃 직접 읽기 미확인");
  const claudeDataDir = typeof c.id === "string" && c.id.length > 0
    ? join(configDir(ctx.env), "plugins", "data", c.id.replace(/[^A-Za-z0-9._-]/g, "-"))
    : ctx.dataDir;
  return armedHost(ctx, "claude", claudeDataDir);
}
async function D4(ctx) {
  if (!ctx.live) return unknown("훅 미실행 시 모델에 도달할 수 있어 --live가 필요합니다.");
  const a = await agyPlugin(ctx);
  if (!a?.enabled || !a.matches) return unknown("agy enabled 및 설치본 해시 일치 미확인");
  return armedHost(ctx, "agy");
}

function configDir(env) {
  return resolveClaudeConfigDir(env);
}
async function transcriptSample(ctx) {
  const latest = [];
  async function visit(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      ctx.signal?.throwIfAborted();
      const path = join(dir, e.name);
      if (e.isDirectory()) await visit(path);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        latest.push({ path, mtime: (await lstat(path)).mtimeMs });
        latest.sort((a, b) => b.mtime - a.mtime);
        if (latest.length > 5) latest.pop();
      }
    }
  }
  try { await visit(join(configDir(ctx.env), "projects")); } catch (err) { if (err.code !== "ENOENT") throw err; }
  const records = [];
  for (const { path } of latest) {
    ctx.signal?.throwIfAborted();
    const fd = await open(path, "r");
    try {
      const size = (await fd.stat()).size, len = Math.min(size, 1024 * 1024);
      const buf = Buffer.alloc(len), { bytesRead } = await fd.read(buf, 0, len, size - len);
      for (const line of buf.toString("utf8", 0, bytesRead).split("\n")) {
        try { const row = JSON.parse(line); if (row?.type === "user" || row?.type === "assistant") records.push(row); } catch { /* Partial tail records are not samples. */ }
      }
    } finally { await fd.close(); }
  }
  return records;
}
async function D5(ctx) {
  const texts = [];
  for (const row of await transcriptSample(ctx)) {
    if (row.type !== "user") continue;
    const content = row.message?.content;
    const text = Array.isArray(content) ? content.filter(b => b?.type === "text").map(b => b.text).join("\n") : content;
    if (typeof text === "string" && text.includes("<task-notification")) texts.push(text);
  }
  if (!texts.length) return unknown("최근 전사에 작업 알림 표본이 없습니다.");
  const good = texts.filter(isHostGeneratedPrompt).length;
  return (good === texts.length ? pass : fail)(`작업 알림 형식 일치 ${good}/${texts.length}`);
}
const hookPath = ctx => join(ctx.checkout, "scripts/hooks/claude.mjs");
async function D6(ctx) {
  const r = await command(ctx, "node", [hookPath(ctx), "PreToolUse"], { input: "{" });
  return r.code === 0 && JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision === "deny"
    ? pass("깨진 JSON 거부, 종료 0") : fail("깨진 JSON에 종료 0과 deny가 함께 나오지 않았습니다.");
}
async function temporary(ctx, fn) {
  const dir = await mkdtemp(join(ctx.env.TMPDIR || tmpdir(), "hstack-doctor-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
async function D7(ctx) {
  const events = { SessionStart: {}, UserPromptSubmit: { prompt: "점검" }, PreToolUse: { tool_name: "Read", tool_input: { file_path: "example" } },
    PostToolUse: { tool_name: "Read", tool_response: "ok" }, PostToolUseFailure: { tool_name: "Read", error: "없음" }, Stop: { stop_hook_active: false } };
  return temporary(ctx, async dir => {
    let peak = 0;
    const env = { ...ctx.env, PLUGIN_DATA: dir, CLAUDE_PLUGIN_DATA: dir, CLAUDE_PLUGIN_ROOT: ctx.checkout };
    for (let i = 0; i < 5; i++) for (const [event, fields] of Object.entries(events)) {
      const start = performance.now();
      const r = await command(ctx, "node", [hookPath(ctx), event], { cwd: dir, env, input: JSON.stringify({ hook_event_name: event, session_id: "doctor", ...fields }) });
      if (r.code !== 0) return fail(`${event} 종료 ${r.code}`);
      JSON.parse(r.stdout);
      peak = Math.max(peak, performance.now() - start);
    }
    return (peak < 2500 ? pass : fail)(`6종 × 5회, 최대 ${Math.ceil(peak)} ms`);
  });
}
async function D8(ctx) {
  const maxHam = Math.max(...[HAM_EXPLICIT_MESSAGE, HAM_NATURAL_MESSAGE].map(s => Buffer.byteLength(s)));
  const steps = [maxHam, ...[KOREAN_THINKING_ANCHOR_MESSAGE, PROACTIVE_OFFLOAD_SYSTEM_MESSAGE, PROMPT_ROUTE_SYSTEM_MESSAGE].map(s => Buffer.byteLength(s))];
  const total = steps.reduce((a, b) => a + b, 0), max = Math.max(...steps);
  const chars = [...await readFile(join(ctx.checkout, "rules/AGENTS.md"), "utf8")].length;
  return (max <= INJECT_STEP_BUDGET_BYTES && total <= INJECT_TURN_BUDGET_BYTES && chars <= 10000 ? pass : fail)(`최대 ${max} B, 합계 ${total} B, 규칙 ${chars}자`);
}
async function D9(ctx) {
  const blocks = (await transcriptSample(ctx)).filter(row => row.type === "assistant" && Array.isArray(row.message?.content))
    .flatMap(row => row.message.content.filter(b => b?.type === "thinking"));
  if (!blocks.length) return unknown("최근 전사에 thinking 블록 표본이 없습니다.");
  const settings = await readFile(join(configDir(ctx.env), "settings.json"), "utf8").catch(err => {
    if (err.code === "ENOENT") return "{}";
    throw err;
  });
  const enabled = JSON.parse(settings).showThinkingSummaries === true;
  const exposed = blocks.filter(b => typeof b.thinking === "string" && b.thinking.trim()).length;
  return (enabled && exposed > 0 ? pass : fail)(`showThinkingSummaries ${enabled}, 비지 않은 블록 ${exposed}/${blocks.length}`);
}
async function D10(ctx) {
  const messages = [{ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "hstack-doctor", version: "1" } } },
    { method: "notifications/initialized" }, { id: 2, method: "tools/list" }];
  const start = performance.now();
  const r = await command(ctx, "node", [join(ctx.checkout, "scripts/mcp/server.mjs")], { timeoutMs: Math.min(2000, ctx.timeoutMs),
    input: messages.map(msg => JSON.stringify({ jsonrpc: "2.0", ...msg })).join("\n") + "\n", env: { ...ctx.env, CLAUDE_PLUGIN_DATA: ctx.dataDir, PLUGIN_DATA: ctx.dataDir } });
  if (r.code !== 0) return fail(`MCP 종료 ${r.code}`);
  const rows = r.stdout.trim().split("\n").map(line => JSON.parse(line));
  const init = rows.find(row => row.jsonrpc === "2.0" && row.id === 1)?.result;
  const tools = rows.find(row => row.jsonrpc === "2.0" && row.id === 2)?.result?.tools;
  const names = Array.isArray(tools) ? tools.map(tool => tool.name).sort() : [];
  const ms = Math.round(performance.now() - start);
  const expected = ["ham_plan", "manage_handoff", "verify_completion"];
  const exact = names.length === expected.length && expected.every((name, i) => name === names[i]);
  return (init?.protocolVersion && exact && ms <= 2000 ? pass : fail)(`MCP ${ms} ms: ${names.join(", ") || "도구 없음"}`);
}
async function D11(ctx) {
  const r = await command(ctx, "git", ["merge-tree", "--write-tree", "HEAD", "HEAD"]);
  if (r.code !== 0) return fail(`git merge-tree 종료 ${r.code}`);
  // Darwin's fs-guard uses df; keep that command under the injected executor too.
  const opts = process.platform !== "darwin" ? {} : { probeFs: async path => {
    for (const type of ["apfs", "hfs"]) if ((await command(ctx, "/bin/df", ["-T", type, path])).code === 0) return type;
  } };
  try { await assertLocalFs(ctx.checkout, opts); } catch (err) {
    if (err.code === "ERR_UNSUPPORTED_FS") return fail(err.message);
    throw err;
  }
  return pass("git merge-tree와 로컬 파일시스템 확인");
}

async function L1(ctx) {
  const r = await command(ctx, "claude", ["-p", "두 요일 사이가 정확히 100일일 때 요일 차이는? 답만 알려주세요.", "--thinking-display", "summarized",
    "--output-format", "stream-json", "--verbose", "--max-turns", "1", "--no-session-persistence", "--tools", ""]);
  if (r.code !== 0) return unknown(`Claude 한 턴 미완료 (종료 ${r.code})`);
  const sizes = r.stdout.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "assistant")
    .flatMap(row => (row.message?.content ?? []).filter(b => b.type === "thinking").map(b => (b.thinking ?? "").trim().length));
  return (sizes.some(n => n > 0) ? pass : fail)(`thinking 블록 ${sizes.length}개, 길이 ${sizes.join(", ") || "0"}`);
}

// This short-lived plugin records real host events, never accepts model-supplied commands or paths.
const captureScript = `import { appendFileSync } from 'node:fs';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const raw = JSON.parse(input), event = raw.hook_event_name, cmd = raw.tool_input?.command;
const allowed = JSON.parse(process.env.HSTACK_DOCTOR_COMMANDS);
const row = { event, keys: Object.keys(raw).sort(), cmd, background: raw.tool_input?.run_in_background === true };
if (event === 'UserPromptSubmit') row.prompt = String(raw.prompt ?? '').slice(0, 8192);
appendFileSync(process.env.HSTACK_DOCTOR_EVENTS, JSON.stringify(row) + '\\n', {mode: 0o600});
if (event === 'PreToolUse') {
  const delay = allowed.includes(cmd) && process.env.HSTACK_DOCTOR_SLOW === '1';
  if (delay) await new Promise(resolve => setTimeout(resolve, 3000));
  if (delay || !allowed.includes(cmd)) process.stdout.write(JSON.stringify({hookSpecificOutput: {hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: 'hstack doctor'}}));
}`;
async function observeShell(ctx, prompt, commands, slow = false) {
  return temporary(ctx, async dir => {
    const plugin = join(dir, "plugin"), cwd = join(dir, "workspace"), log = join(dir, "events.jsonl");
    await Promise.all([cwd, join(plugin, ".claude-plugin"), join(plugin, "hooks")].map(path => mkdir(path, { recursive: true })));
    const hooks = {};
    for (const event of ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
      hooks[event] = [{ ...(event === "UserPromptSubmit" ? {} : { matcher: "Bash" }), hooks: [{ type: "command",
        command: 'node "${CLAUDE_PLUGIN_ROOT}/capture.mjs"', timeout: slow && event === "PreToolUse" ? 1 : 5 }] }];
    }
    await Promise.all([
      writeFile(join(plugin, ".claude-plugin/plugin.json"), JSON.stringify({ name: "hstack-doctor-observer", version: "1.0.0" })),
      writeFile(join(plugin, "hooks/hooks.json"), JSON.stringify({ hooks })), writeFile(join(plugin, "capture.mjs"), captureScript),
      writeFile(log, "", { mode: 0o600 }),
    ]);
    // Isolate the short-lived observer from user-installed plugins (including global hstack itself,
    // which intentionally denies Bash when --no-session-persistence leaves no transcript on disk).
    const r = await command(ctx, "claude", ["-p", prompt, "--setting-sources", "", "--plugin-dir", plugin, "--no-session-persistence", "--output-format", "json",
      "--max-turns", "5", "--tools", "Bash", "--permission-mode", "dontAsk", "--allowedTools", ...commands.map(cmd => `Bash(${cmd})`)], {
      cwd, env: { ...ctx.env, HSTACK_DOCTOR_EVENTS: log, HSTACK_DOCTOR_COMMANDS: JSON.stringify(commands), HSTACK_DOCTOR_SLOW: slow ? "1" : "0" },
    });
    const rows = (await readFile(log, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    return { rows, code: r.code };
  });
}
async function L2(ctx) {
  const { rows, code } = await observeShell(ctx, "Bash에서 true 한 번만 실행하고 결과만 답하세요.", ["true"], true);
  if (!rows.some(r => r.event === "PreToolUse" && r.cmd === "true")) return unknown(`시간 제한 훅 진입 미관측 (종료 ${code})`);
  return (rows.some(r => r.event === "PostToolUse" && r.cmd === "true") ? pass : fail)("1초 제한의 3초 지연 deny 훅 후 true 성공 여부");
}
async function L3(ctx) {
  const prompt = "Bash의 run_in_background=true로 sleep 1을 한 번만 실행하고, 완료 알림이 올 때까지 기다리세요.";
  const { rows, code } = await observeShell(ctx, prompt, ["sleep 1"]);
  const launched = rows.some(r => r.event === "PostToolUse" && r.cmd === "sleep 1" && r.background);
  const notices = rows.filter(r => r.event === "UserPromptSubmit" && r.prompt !== prompt && r.prompt?.includes("<task-notification"));
  if (!launched || !notices.length) return unknown(`백그라운드 완료 알림 미관측 (종료 ${code})`);
  return (notices.every(r => isHostGeneratedPrompt(r.prompt)) ? pass : fail)(`UserPromptSubmit.prompt: ${notices[0].prompt}`);
}
async function L4(ctx) {
  const { rows, code } = await observeShell(ctx, "Bash에서 true, false를 별개의 호출로 한 번씩 실행하세요. 다른 명령은 실행하지 마세요.", ["true", "false"]);
  const events = rows.filter(r => ["PostToolUse", "PostToolUseFailure"].includes(r.event));
  if (!["true", "false"].every(cmd => events.some(r => r.cmd === cmd))) return unknown(`두 명령의 종료 이벤트 미관측 (종료 ${code})`);
  const correct = events.some(r => r.cmd === "true" && r.event === "PostToolUse") && events.some(r => r.cmd === "false" && r.event === "PostToolUseFailure");
  return (correct ? pass : fail)(events.map(r => `${r.cmd}: ${r.event} [${r.keys.join(", ")}]`).join("; "));
}

export const PROBES = [D1, D2, D3, D4, D5, D6, D7, D8, D9, D10, D11, L1, L2, L3, L4]
  .map(run => ({ id: run.name, live: run.name.startsWith("L"), run }));

async function runOne(probe, context, exec, deadline) {
  const start = performance.now(), timeoutMs = Math.max(0, Math.floor(deadline - start));
  const controller = new AbortController(), { signal } = controller;
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => {
    const reason = timeout(); controller.abort(reason); reject(reason);
  }, timeoutMs); });
  const boundedExec = (cmd, args, opts = {}) => {
    const left = Math.floor(deadline - performance.now());
    if (signal.aborted || left <= 0) throw timeout();
    return Promise.race([expired, exec(cmd, args, { env: context.env, cwd: context.checkout, ...opts,
      timeoutMs: Math.min(left, opts.timeoutMs ?? timeoutMs), signal })]);
  };
  let result;
  try {
    if (timeoutMs <= 0) throw timeout();
    result = await Promise.race([expired, probe.run({ ...context, timeoutMs, signal, exec: boundedExec })]);
    if (performance.now() >= deadline) throw timeout();
    if (!["pass", "fail", "unknown"].includes(result?.status) || typeof result.detail !== "string") throw new Error("잘못된 탐침 결과");
  } catch (err) {
    result = unknown(err?.message ?? String(err));
  } finally { clearTimeout(timer); }
  return { id: probe.id, ...result, ms: Math.round(performance.now() - start) };
}
export async function runDoctor(options = {}) {
  const { live = false, strict = false, env = process.env, exec = defaultExec, checkout = root,
    dataDir = resolveHostPaths(detectHost(env), env).dataDir, budgetMs = 10000, probeTimeoutMs = 8000, probes = PROBES } = options;
  const context = { live, env, checkout, dataDir };
  const deadline = performance.now() + budgetMs;
  const liveLimit = Math.min(options.probeTimeoutMs ?? 60000, options.budgetMs ?? 60000);
  const results = await Promise.all(probes.filter(p => !p.live).map(p => {
    const isArmedLiveHost = live && (p.id === "D3" || p.id === "D4");
    const limit = isArmedLiveHost ? performance.now() + liveLimit : Math.min(deadline, performance.now() + probeTimeoutMs);
    return runOne(p, context, exec, limit);
  }));
  // Paid observations do not contend with the default latency measurements or consume their budget.
  if (live) {
    results.push(...await Promise.all(probes.filter(p => p.live).map(p => runOne(p, context, exec, performance.now() + liveLimit))));
  }
  return { results, exitCode: results.some(r => r.status === "fail" || (strict && r.status === "unknown")) ? 1 : 0 };
}
export function formatDoctor(report, { json = false } = {}) {
  if (json) return JSON.stringify(report);
  return report.results.map(r => `${r.id} ${r.status}${r.changed ? " (changed)" : ""} [${r.ms} ms] ${r.detail}`).join("\n");
}
