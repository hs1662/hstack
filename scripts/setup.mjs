// 계층 4 Setup: setup / doctor (D1~D11 + --live L1~L4, 총 15건) / uninstall 및 양 호스트(Antigravity + Claude Code) 동기화
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultDataDir, ensureDir, readJsonSafe, resolveClaudeConfigDir,
  safeParseJson, writeJsonAtomic,
} from "./core/io.mjs";
import { handlePreInvocation } from "./prompt-router.mjs";
import { createMcpServerHandler } from "./mcp/server.mjs";
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGY_PLUGIN_NAME = "hstack";
const SYNC_ITEMS = [
  "plugin.json", "hooks.json", "mcp_config.json", ".claude-plugin",
  "scripts", "rules", "agents", "skills", "README.md", "README.ko.md",
];
function agyPluginDir(env = process.env) {
  return join(resolve(env.AGY_CONFIG_DIR?.trim() || join(homedir(), ".gemini", "config")), "plugins", AGY_PLUGIN_NAME);
}
function syncDir(srcRoot, dstRoot) {
  ensureDir(dstRoot, 0o755);
  // 구버전 잔여 스크립트·파일이 남지 않도록 동기화 대상 디렉터리를 깨끗이 교체
  for (const item of SYNC_ITEMS) {
    const src = join(srcRoot, item);
    const dst = join(dstRoot, item);
    if (!existsSync(src)) continue;
    if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
    cpSync(src, dst, { recursive: true });
  }
}
function syncClaudePluginCache(srcRoot, env = process.env) {
  const claudeDir = resolveClaudeConfigDir(env);
  const installedPath = join(claudeDir, "plugins", "installed_plugins.json");
  const installed = readJsonSafe(installedPath, null);
  const synced = [];
  if (installed?.plugins && typeof installed.plugins === "object") {
    for (const [key, entries] of Object.entries(installed.plugins)) {
      if (!key.startsWith("hstack@")) continue;
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry?.installPath && existsSync(entry.installPath)) {
          syncDir(srcRoot, entry.installPath);
          synced.push(entry.installPath);
        }
      }
    }
  }
  return synced;
}
export function runSetup(opts = {}) {
  const env = opts.env ?? process.env;
  const srcRoot = opts.srcRoot ?? PLUGIN_ROOT;
  const agyDst = agyPluginDir(env);
  const dataDir = defaultDataDir(env);
  ensureDir(dataDir, 0o700);
  if (resolve(srcRoot) !== resolve(agyDst)) syncDir(srcRoot, agyDst);
  const claudeSynced = syncClaudePluginCache(srcRoot, env);
  return {
    ok: true, action: "setup", source: srcRoot,
    antigravityDir: agyDst, claudeSynced, dataDir,
  };
}
export function runUninstall(opts = {}) {
  const env = opts.env ?? process.env;
  const agyDst = agyPluginDir(env);
  let removed = false;
  if (existsSync(agyDst) && resolve(agyDst) !== resolve(PLUGIN_ROOT)) {
    rmSync(agyDst, { recursive: true, force: true });
    removed = true;
  }
  return { ok: true, action: "uninstall", antigravityDir: agyDst, removed };
}
export function runDoctor(opts = {}) {
  const env = opts.env ?? process.env;
  const root = opts.pluginRoot ?? PLUGIN_ROOT;
  const agyDst = agyPluginDir(env);
  const dataDir = defaultDataDir(env);
  const live = Boolean(opts.live);
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });
  // D1~D11 정적·계약 진단
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add("D1_node_version", nodeMajor >= 18, `Node ${process.versions.node}`);
  const pkg = readJsonSafe(join(root, "plugin.json"), null);
  add("D2_plugin_manifest", Boolean(pkg?.name), pkg?.name || "missing plugin.json");
  const agyHooks = readJsonSafe(join(root, "hooks.json"), null);
  const claudeHooks = readJsonSafe(join(root, ".claude-plugin", "hooks.json"), null);
  add("D3_hooks_manifests", Boolean(agyHooks && claudeHooks), "Antigravity + Claude hooks.json");
  const mcpCfg = readJsonSafe(join(root, "mcp_config.json"), null);
  add("D4_mcp_config", Boolean(mcpCfg), "mcp_config.json valid");
  const requiredScripts = [
    "scripts/prompt-router.mjs", "scripts/pre-tool-use.mjs", "scripts/pre-tool-gate.mjs",
    "scripts/post-tool-use.mjs", "scripts/post-invocation.mjs", "scripts/stop.mjs",
    "scripts/hooks/claude.mjs", "scripts/mcp/server.mjs",
    "scripts/ham/plan.mjs", "scripts/setup.mjs",
  ];
  const missingScripts = requiredScripts.filter((p) => !existsSync(join(root, p)));
  add("D5_entrypoints", missingScripts.length === 0, missingScripts.length ? `missing: ${missingScripts.join(",")}` : `${requiredScripts.length} entrypoints ok`);
  const syntaxBad = [];
  for (const rel of requiredScripts) {
    const r = spawnSync(process.execPath, ["--check", join(root, rel)], { encoding: "utf8" });
    if (r.status !== 0) syntaxBad.push(rel);
  }
  add("D6_syntax_check", syntaxBad.length === 0, syntaxBad.length ? `syntax error: ${syntaxBad.join(",")}` : "all syntax ok");
  const agyInstalled = existsSync(join(agyDst, "scripts", "prompt-router.mjs"));
  add("D7_agy_installed", agyInstalled, agyDst);
  ensureDir(dataDir, 0o700);
  const dataMode = statSync(dataDir).mode & 0o002;
  add("D8_data_dir_safe", dataMode === 0, dataDir);
  const probeAgy = handlePreInvocation({ prompt: "[hstack:doctor-probe]", cwd: root }, { dataDir });
  const probeMsg = probeAgy?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  add("D9_router_probe", probeMsg.includes("[hstack:doctor-ok]"), "PreInvocation probe");
  const mcp = createMcpServerHandler({ cwd: root, dataDir });
  const toolsList = mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const toolNames = (toolsList?.result?.tools ?? []).map((t) => t.name);
  add("D10_mcp_tools", ["verify_completion", "manage_handoff", "ham_plan"].every((t) => toolNames.includes(t)), toolNames.join(","));
  const claudeHookCheck = spawnSync(process.execPath, [join(root, "scripts/hooks/claude.mjs"), "UserPromptSubmit"], {
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "doc", cwd: root, prompt: "[hstack:doctor-probe]" }),
    encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir },
  });
  const claudeParsed = safeParseJson(claudeHookCheck.stdout, {});
  add("D11_claude_hook_cli", String(claudeParsed?.hookSpecificOutput?.additionalContext ?? "").includes("[hstack:doctor-ok]"), "Claude hook CLI probe");
  // --live L1~L4 실제 프로세스 종단 검증
  if (live) {
    const agyCli = spawnSync(process.execPath, [join(root, "scripts/prompt-router.mjs")], {
      input: JSON.stringify({ prompt: "[hstack:doctor-probe]", cwd: root }), encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir },
    });
    add("L1_agy_hook_spawn", agyCli.status === 0 && agyCli.stdout.includes("[hstack:doctor-ok]"), `exit=${agyCli.status}`);
    const handoffCli = spawnSync(process.execPath, [join(root, "scripts/mcp/server.mjs"), "--cli", "handoff", "list", "--cwd", root], {
      encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir },
    });
    add("L2_handoff_cli_spawn", handoffCli.status === 0 && handoffCli.stdout.includes("snapshots"), `exit=${handoffCli.status}`);
    const mcpCli = spawnSync(process.execPath, [join(root, "scripts/mcp/server.mjs")], {
      input: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n", encoding: "utf8",
    });
    add("L3_mcp_stdio_spawn", mcpCli.status === 0 && mcpCli.stdout.includes("verify_completion"), `exit=${mcpCli.status}`);
    let gitOk = false;
    try { execFileSync("git", ["--version"], { stdio: "ignore" }); gitOk = true; } catch {}
    add("L4_git_available", gitOk, gitOk ? "git ok" : "git missing");
  }
  const ok = checks.every((c) => c.ok);
  return { ok, action: "doctor", passed: checks.filter((c) => c.ok).length, total: checks.length, checks };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const sub = args[0] || "doctor";
  const live = args.includes("--live");
  let res;
  if (sub === "setup") res = runSetup();
  else if (sub === "uninstall") res = runUninstall();
  else res = runDoctor({ live });
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  process.exit(res.ok ? 0 : 1);
}
