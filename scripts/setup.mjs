// 계층 4 Setup: setup / doctor (D1~D12 정적 12건 + --live L1~L5 총 17건 + nativeDoctor + ulwDoctor) / uninstall
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir, ensureDir, isSymlink, readJsonSafe, resolveClaudeConfigDir, safeParseJson, sha256 } from "./core/io.mjs";
import { handlePreInvocation } from "./prompt-router.mjs";
import { createMcpServerHandler } from "./mcp/server.mjs";
import { runNativeDoctor } from "./governance/native-harness.mjs";
import { inspectUlwReadiness } from "./ulw/engine.mjs";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SYNC_ITEMS = ["plugin.json", "hooks.json", "mcp_config.json", ".claude-plugin", "scripts", "rules", "agents", "skills", "assets", "LICENSE", "README.md", "README.ko.md"];
const ALLOWED_TOOLS = new Set(["read_file", "edit_file", "write_file", "run_command", "manage_task", "search_web", "send_message", "update_steps", "ask_question", "schedule", "Read", "Edit", "MultiEdit", "Write", "Bash", "Grep", "Glob", "LS", "WebSearch", "WebFetch", "mcp_hstack_gate_verify_completion", "mcp_hstack_gate_manage_handoff", "mcp_hstack_gate_manage_squad", "mcp_hstack_gate_manage_ulw", "mcp__plugin_hstack_gate__verify_completion", "mcp__plugin_hstack_gate__manage_handoff", "mcp__plugin_hstack_gate__manage_squad", "mcp__plugin_hstack_gate__manage_ulw"]);
const READONLY_AGENTS = new Set(["ham-auditor.md", "ham-challenger.md", "hstack-auditor.md", "hstack-challenger.md"]);
const WRITE_SHELL_TOOLS = new Set(["edit_file", "write_file", "run_command", "manage_task", "Edit", "MultiEdit", "Write", "NotebookEdit", "Bash", "PowerShell", "mcp_hstack_gate_verify_completion", "mcp_hstack_gate_manage_handoff", "mcp_hstack_gate_manage_squad", "mcp_hstack_gate_manage_ulw", "mcp__plugin_hstack_gate__verify_completion", "mcp__plugin_hstack_gate__manage_handoff", "mcp__plugin_hstack_gate__manage_squad", "mcp__plugin_hstack_gate__manage_ulw"]);

function parseTools(content) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(content ?? ""));
  if (!fm) return null;
  const lines = fm[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const inl = /^\s*tools\s*:\s*\[([^\]]*)\]\s*$/.exec(lines[i]);
    if (inl) return inl[1].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
    if (/^\s*tools\s*:\s*$/.test(lines[i])) {
      const out = [];
      for (let j = i + 1; j < lines.length; j++) { const m = /^\s*-\s+(.+?)\s*$/.exec(lines[j]); if (!m) break; out.push(m[1].trim().replace(/^['"]|['"]$/g, "")); }
      return out;
    }
    const sc = /^\s*tools\s*:\s*(.+?)\s*$/.exec(lines[i]);
    if (sc) return sc[1].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  }
  return [];
}
export function validateAgentFrontmatterTools(root) {
  const issues = [];
  for (const [dir, pre] of [[join(root, "agents"), ""], [join(root, ".claude-plugin", "agents"), ".claude-plugin/"]]) {
    if (!existsSync(dir)) continue;
    if (isSymlink(dir)) { issues.push(`${pre}agents: symlink`); continue; }
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      const full = join(dir, e.name), lbl = `${pre}${e.name}`;
      if (isSymlink(full)) { issues.push(`${lbl}: symlink`); continue; }
      const tools = parseTools(readFileSync(full, "utf8"));
      if (tools === null) { issues.push(`${lbl}: missing frontmatter`); continue; }
      for (const t of tools) {
        if (!ALLOWED_TOOLS.has(t)) issues.push(`${lbl}: disallowed tool ${t}`);
        if (READONLY_AGENTS.has(e.name) && WRITE_SHELL_TOOLS.has(t)) issues.push(`${lbl}: write/shell ${t} forbidden`);
      }
    }
  }
  return { ok: issues.length === 0, issues };
}
const agyPluginDir = (env = process.env) => join(resolve(env.AGY_CONFIG_DIR?.trim() || join(homedir(), ".gemini", "config")), "plugins", "hstack");
function copyTreeSafe(src, dst) {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) return;
  let dstSt = null; try { dstSt = lstatSync(dst); } catch {}
  if (dstSt && (dstSt.isSymbolicLink() || st.isDirectory() !== dstSt.isDirectory())) rmSync(dst, { recursive: true, force: true });
  if (st.isDirectory()) {
    ensureDir(dst, 0o755);
    const keep = new Set();
    for (const e of readdirSync(src, { withFileTypes: true })) { if (!e.isSymbolicLink()) { keep.add(e.name); copyTreeSafe(join(src, e.name), join(dst, e.name)); } }
    for (const e of readdirSync(dst, { withFileTypes: true })) if (!keep.has(e.name)) rmSync(join(dst, e.name), { recursive: true, force: true });
    return;
  }
  cpSync(src, dst, { force: true, verbatimSymlinks: true });
}
function syncDir(srcRoot, dstRoot) {
  if (resolve(srcRoot) === resolve(dstRoot)) return;
  if (isSymlink(dstRoot)) throw new Error(`Refusing to sync into symlink target: ${dstRoot}`);
  ensureDir(dstRoot, 0o755);
  if (isSymlink(dstRoot)) throw new Error(`Refusing to sync into symlink target: ${dstRoot}`);
  const keep = new Set();
  for (const item of SYNC_ITEMS) {
    const s = join(srcRoot, item);
    if (existsSync(s) && !isSymlink(s)) { keep.add(item); copyTreeSafe(s, join(dstRoot, item)); }
  }
  for (const name of readdirSync(dstRoot)) if (!keep.has(name)) rmSync(join(dstRoot, name), { recursive: true, force: true });
}
function inspectClaudeInstalls(env = process.env) {
  const base = resolve(join(resolveClaudeConfigDir(env), "plugins")), valid = [], broken = [];
  if (!existsSync(base) || isSymlink(base)) return { valid, broken };
  let realBase; try { realBase = realpathSync(base); } catch { return { valid, broken }; }
  const inst = readJsonSafe(join(base, "installed_plugins.json"), null);
  for (const [k, entries] of Object.entries(inst?.plugins ?? {})) {
    if (!k.startsWith("hstack@")) continue;
    for (const e of Array.isArray(entries) ? entries : []) {
      if (typeof e?.installPath !== "string") continue;
      const ri = resolve(e.installPath);
      if (!ri.startsWith(`${base}/`)) continue;
      let par = dirname(ri); while (par !== dirname(par) && !existsSync(par)) par = dirname(par);
      try { const rp = realpathSync(par); if (rp !== realBase && !rp.startsWith(`${realBase}/`)) continue; } catch { continue; }
      if (!existsSync(ri) || isSymlink(ri)) { broken.push(ri); continue; }
      try { if (realpathSync(ri).startsWith(`${realBase}/`)) valid.push(ri); } catch { broken.push(ri); }
    }
  }
  return { valid, broken };
}
const VM_SCRIPT = 'import vm from "node:vm";import fs from "node:fs";const b=[];for(const[r,a]of JSON.parse(fs.readFileSync(0,"utf8"))){try{new vm.SourceTextModule(fs.readFileSync(a,"utf8").replace(/^#![^\\r\\n]*/,""),{identifier:a});}catch{b.push(r);}}process.stdout.write(JSON.stringify(b));';
export function checkMjsSyntaxBatch(root, targets = []) {
  if (!targets.length) return { syntaxBad: [], usedBatch: true };
  const r = spawnSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", VM_SCRIPT], { input: JSON.stringify(targets.map((rel) => [rel, join(root, rel)])), encoding: "utf8", timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
  if (r.status === 0 && !r.error) { const p = safeParseJson(r.stdout, null); if (Array.isArray(p)) return { syntaxBad: p, usedBatch: true }; }
  return { syntaxBad: targets.filter((rel) => spawnSync(process.execPath, ["--check", join(root, rel)], { encoding: "utf8" }).status !== 0), usedBatch: false };
}
function collectMjs(dir, base = dir) {
  const out = [];
  if (!existsSync(dir) || isSymlink(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...collectMjs(full, base));
    else if (e.isFile() && e.name.endsWith(".mjs")) out.push(full.slice(base.length + 1).replace(/\\/g, "/"));
  }
  return out;
}
function manifestHashes(root, recSym = false) {
  const map = new Map();
  const walk = (abs, rel) => {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) { if (recSym) map.set(rel, "SYMLINK"); return; }
    if (st.isDirectory()) { for (const e of readdirSync(abs, { withFileTypes: true })) walk(join(abs, e.name), `${rel}/${e.name}`); return; }
    if (st.isFile()) map.set(rel, sha256(readFileSync(abs)));
  };
  for (const it of SYNC_ITEMS) { const f = join(root, it); if (existsSync(f) && !isSymlink(f)) walk(f, it); }
  return map;
}
function matchManifest(srcH, dstRoot, allowedTop) {
  if (!existsSync(dstRoot) || isSymlink(dstRoot)) return false;
  for (const n of readdirSync(dstRoot)) if (!allowedTop.has(n)) return false;
  const dstH = manifestHashes(dstRoot, true);
  if (srcH.size !== dstH.size) return false;
  for (const [k, v] of srcH.entries()) if (dstH.get(k) !== v) return false;
  return true;
}
export function runSetup(opts = {}) {
  const env = opts.env ?? process.env, srcRoot = opts.srcRoot ?? PLUGIN_ROOT, agyDst = agyPluginDir(env), dataDir = defaultDataDir(env);
  ensureDir(dataDir, 0o700);
  if (resolve(srcRoot) !== resolve(agyDst)) syncDir(srcRoot, agyDst);
  const claudeSynced = inspectClaudeInstalls(env).valid.map((p) => { syncDir(srcRoot, p); return p; });
  return { ok: true, action: "setup", source: srcRoot, antigravityDir: agyDst, claudeSynced, dataDir };
}
export function runUninstall(opts = {}) {
  const env = opts.env ?? process.env, root = opts.pluginRoot ?? PLUGIN_ROOT, agyDst = agyPluginDir(env);
  let removed = false;
  if (resolve(agyDst) !== resolve(root)) {
    if (isSymlink(agyDst)) { unlinkSync(agyDst); removed = true; }
    else if (existsSync(agyDst)) { rmSync(agyDst, { recursive: true, force: true }); removed = true; }
  }
  return { ok: true, action: "uninstall", antigravityDir: agyDst, removed, claudeRemaining: inspectClaudeInstalls(env).valid.length };
}
export function runDoctor(opts = {}) {
  const env = opts.env ?? process.env, root = opts.pluginRoot ?? PLUGIN_ROOT, agyDst = agyPluginDir(env), dataDir = defaultDataDir(env);
  const checks = [], add = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });
  add("D1_node_version", Number(process.versions.node.split(".")[0]) >= 18, `Node ${process.versions.node}`);
  const pkg = readJsonSafe(join(root, "plugin.json"), null), cPkg = readJsonSafe(join(root, ".claude-plugin", "plugin.json"), null), mp = readJsonSafe(join(root, ".claude-plugin", "marketplace.json"), null);
  const sVer = /version:\s*"([^"]+)"/.exec(existsSync(join(root, "scripts/mcp/server.mjs")) ? readFileSync(join(root, "scripts/mcp/server.mjs"), "utf8") : "")?.[1] ?? "";
  const aTools = validateAgentFrontmatterTools(root);
  const cAgentsOk = Array.isArray(cPkg?.agents) && cPkg.agents.length > 0 && cPkg.agents.every((rel) => typeof rel === "string" && existsSync(join(root, rel)));
  const mOk = Boolean(pkg?.name && cPkg?.name && pkg.version && pkg.version === cPkg.version && pkg.version === sVer && mp?.name?.trim() && Array.isArray(mp.plugins) && mp.plugins.some((p) => p?.name === pkg.name) && aTools.ok && cAgentsOk);
  add("D2_plugin_manifest", mOk, mOk ? `${pkg.name}@${pkg.version}` : (!aTools.ok ? `agent tools invalid: ${aTools.issues.join("; ")}` : (!cAgentsOk ? "claude manifest agents missing" : "manifest mismatch")));
  const ah = readJsonSafe(join(root, "hooks.json"), null), ch = readJsonSafe(join(root, ".claude-plugin", "hooks.json"), null);
  add("D3_hooks_manifests", Boolean(ah?.["hstack-guard"]?.SessionStart && ah?.["hstack-guard"]?.PreToolUse && ah?.["hstack-guard"]?.Stop && ch?.hooks?.SessionStart && ch?.hooks?.PreToolUse && ch?.hooks?.Stop), "Antigravity + Claude hooks");
  const mc = readJsonSafe(join(root, "mcp_config.json"), null), cm = readJsonSafe(join(root, ".claude-plugin", "mcp.json"), null);
  add("D4_mcp_config", Boolean(mc?.mcpServers?.gate && cm?.mcpServers?.gate), "MCP config valid");
  const req = ["scripts/session-start.mjs", "scripts/prompt-router.mjs", "scripts/pre-tool-use.mjs", "scripts/pre-tool-gate.mjs", "scripts/post-invocation.mjs", "scripts/stop.mjs", "scripts/hooks/claude.mjs", "scripts/mcp/server.mjs", "scripts/loop2/runner.mjs", "scripts/ulw/router.mjs", "scripts/ulw/worktree.mjs", "scripts/ulw/runners.mjs", "scripts/ulw/library.mjs", "scripts/ulw/engine.mjs", "scripts/setup.mjs"];
  const miss = req.filter((p) => !existsSync(join(root, p)));
  add("D5_entrypoints", !miss.length, miss.length ? `missing: ${miss.join(",")}` : `${req.length} entrypoints ok`);
  const targets = collectMjs(join(root, "scripts"), root);
  const { syntaxBad } = checkMjsSyntaxBatch(root, targets.length ? targets : req);
  add("D6_syntax_check", !syntaxBad.length, syntaxBad.length ? `syntax error: ${syntaxBad.join(",")}` : `${targets.length} modules ok`);
  const srcH = manifestHashes(root), allowedTop = new Set(SYNC_ITEMS.filter((it) => existsSync(join(root, it)) && !isSymlink(join(root, it))));
  const agyOk = existsSync(join(agyDst, "scripts", "prompt-router.mjs")) && !isSymlink(agyDst) && (resolve(root) === resolve(agyDst) || matchManifest(srcH, agyDst, allowedTop));
  const { valid: cValid, broken: cBroken } = inspectClaudeInstalls(env);
  const synced = agyOk && !cBroken.length && cValid.every((p) => resolve(root) === resolve(p) || matchManifest(srcH, p, allowedTop));
  add("D7_agy_installed", synced, synced ? agyDst : `missing or drifted: ${agyOk ? "claude-cache" : agyDst}`);
  let dSafe = false;
  if (!isSymlink(dataDir)) {
    try {
      if (existsSync(dataDir)) {
        const st = lstatSync(dataDir), mcDir = join(dataDir, "mcp-context");
        dSafe = st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o002) === 0 && (!existsSync(mcDir) || (!isSymlink(mcDir) && lstatSync(mcDir).isDirectory() && (lstatSync(mcDir).mode & 0o077) === 0));
      } else {
        let cur = dirname(resolve(dataDir)); while (cur !== dirname(cur) && !existsSync(cur)) cur = dirname(cur);
        const st = lstatSync(cur); dSafe = st.isDirectory() && !st.isSymbolicLink() && ((st.mode & 0o002) === 0 || (st.mode & 0o1000) !== 0);
      }
    } catch { dSafe = false; }
  }
  add("D8_data_dir_safe", dSafe, dataDir);
  add("D9_router_probe", String(handlePreInvocation({ prompt: "[hstack:doctor-probe]", cwd: root }, { dataDir })?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[hstack:doctor-ok]"), "PreInvocation probe");
  const tNames = (createMcpServerHandler({ cwd: root, dataDir }).handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })?.result?.tools ?? []).map((t) => t.name);
  add("D10_mcp_tools", ["verify_completion", "manage_handoff", "manage_squad", "manage_ulw"].every((t) => tNames.includes(t)), tNames.join(","));
  const cProbe = spawnSync(process.execPath, [join(root, "scripts/hooks/claude.mjs"), "UserPromptSubmit"], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "doc", cwd: root, prompt: "[hstack:doctor-probe]" }), encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir } });
  add("D11_claude_hook_cli", String(safeParseJson(cProbe.stdout, {})?.hookSpecificOutput?.additionalContext ?? "").includes("[hstack:doctor-ok]"), "Claude hook CLI probe");
  const ulwDoctor = inspectUlwReadiness({ env, root });
  add("D12_ulw_readiness", ulwDoctor.ok, `models=${ulwDoctor.fiveModels.length}, runners=${ulwDoctor.availableRunnerCount}/4, genius=${ulwDoctor.geniusHarness.available}, pstack=${ulwDoctor.pstackSheets.presentCount}/4`);
  if (opts.live) {
    const l1 = spawnSync(process.execPath, [join(root, "scripts/prompt-router.mjs")], { input: JSON.stringify({ prompt: "[hstack:doctor-probe]", cwd: root }), encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir } });
    add("L1_agy_hook_spawn", l1.status === 0 && l1.stdout.includes("[hstack:doctor-ok]"), `exit=${l1.status}`);
    const l2 = spawnSync(process.execPath, [join(root, "scripts/mcp/server.mjs"), "--cli", "handoff", "list", "--cwd", root], { encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir } });
    add("L2_handoff_cli_spawn", l2.status === 0 && l2.stdout.includes("snapshots"), `exit=${l2.status}`);
    const l3 = spawnSync(process.execPath, [join(root, "scripts/mcp/server.mjs")], { input: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n", encoding: "utf8" });
    add("L3_mcp_stdio_spawn", l3.status === 0 && l3.stdout.includes("verify_completion") && l3.stdout.includes("manage_squad") && l3.stdout.includes("manage_ulw"), `exit=${l3.status}`);
    let gOk = false; try { execFileSync("git", ["--version"], { stdio: "ignore" }); gOk = true; } catch {}
    add("L4_git_available", gOk, gOk ? "git ok" : "git missing");
    const l5 = spawnSync(process.execPath, [join(root, "scripts/mcp/server.mjs"), "--cli", "squad", "runners", "--no-quota-guard", "--cwd", root], { encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir } });
    add("L5_ulw_cli_spawn", l5.status === 0 && l5.stdout.includes("gpt-6.3-astra"), `exit=${l5.status}`);
  }
  const nativeDoctor = runNativeDoctor({ root: opts.cwd ?? root, env });
  return { ok: checks.every((c) => c.ok), action: "doctor", passed: checks.filter((c) => c.ok).length, total: checks.length, checks, nativeDoctor, ulwDoctor };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2), sub = args[0] || "doctor", ci = args.indexOf("--cwd");
  let res;
  try {
    if (sub === "setup") res = runSetup();
    else if (sub === "uninstall") res = runUninstall();
    else if (sub === "doctor") res = runDoctor({ live: args.includes("--live"), ...(ci >= 0 && args[ci + 1] ? { cwd: resolve(args[ci + 1]) } : {}) });
    else res = { ok: false, action: sub, error: `지원하지 않는 서브커맨드: ${sub}` };
  } catch (e) { res = { ok: false, action: sub, error: String(e?.message ?? e) }; }
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  process.exit(res.ok ? 0 : 1);
}
