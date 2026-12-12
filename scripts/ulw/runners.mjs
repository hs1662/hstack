// ulw-dag 계층 2: 4대 실행 통로(codex, claude, pi, agy) 환경 정화 + 프로세스 그룹 격리 비동기 구동
import { accessSync, constants as fsConst, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { cleanGitEnv, ensureDir, runSubprocessAsync, safeParseJson, writeFileAtomic } from "../core/io.mjs";
import { FIVE_MODELS, normalizeEffortForModel } from "./router.mjs";

export const RUNNER_BINARIES = Object.freeze({
  codex: "codex",
  claude: "claude",
  pi: "pi",
  agy: "agy",
});

export const SCRUBBED_PARENT_HOOK_ENV_KEYS = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
  "PLUGIN_ROOT",
  "PLUGIN_DATA",
  "AGY_PLUGIN_DATA",
  "HSTACK_CONVERSATION_ID",
  "HSTACK_TRANSCRIPT_PATH",
  "HSTACK_IN_NATIVE_VERIFY",
  "HSTACK_PROSE_MODE",
  "HSTACK_HAM_MODE",
  "NODE_TEST_CONTEXT",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
]);

function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  const abs = resolve(filePath);
  try {
    const st = statSync(abs);
    if (!st.isFile()) return false;
    accessSync(abs, fsConst.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBinaryInPath(binName, env = process.env) {
  const dirs = String(env?.PATH ?? "").split(delimiter).map((d) => d.trim()).filter(Boolean);
  for (const d of dirs) {
    if (!isAbsolute(d)) continue;
    const cand = join(d, binName);
    if (isExecutableFile(cand)) return cand;
  }
  const localBin = join(homedir(), ".local", "bin", binName);
  if (isExecutableFile(localBin)) return localBin;
  return null;
}

export function detectAvailableRunners(env = process.env) {
  const result = {};
  for (const [id, binName] of Object.entries(RUNNER_BINARIES)) {
    const found = findBinaryInPath(binName, env);
    result[id] = { id, binName, available: Boolean(found), path: found };
  }
  return result;
}

export function buildSanitizedRunnerEnv(baseEnv = process.env, { runId = "", nodeId = "", tmpDir = "" } = {}) {
  const env = cleanGitEnv(baseEnv);
  for (const k of SCRUBBED_PARENT_HOOK_ENV_KEYS) delete env[k];
  env.CI = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.HSTACK_ULW_WORKER = "1";
  env.HSTACK_HAM_MODE = "off";
  env.PSTACK_SESSION_HOOK = "off";
  if (runId) env.HSTACK_ULW_RUN_ID = String(runId);
  if (nodeId) env.HSTACK_ULW_NODE_ID = String(nodeId);
  if (tmpDir) {
    const absTmp = resolve(tmpDir);
    ensureDir(absTmp, 0o700);
    env.TMPDIR = absTmp;
    env.npm_config_cache = join(absTmp, "npm-cache");
    env.XDG_CACHE_HOME = join(absTmp, "xdg-cache");
  }
  return env;
}

function toAgyModelSlug(modelId, effort) {
  const norm = normalizeEffortForModel(modelId, effort).effort;
  if (modelId === "gemini-4-carbon") return `gemini-4-carbon-${norm}`;
  if (modelId === "gemini-4-neon") return `gemini-4-neon-${norm}`;
  if (modelId === "claude-opus-5-5") return `claude-opus-5-5-${norm}`;
  return modelId;
}

function toPiModelSlug(modelId) {
  const spec = FIVE_MODELS[modelId];
  if (!spec) return modelId;
  if (spec.family === "google") return `google-ai-ultra/${modelId}`;
  if (spec.family === "anthropic") return `anthropic/${modelId}`;
  if (spec.family === "openai") return `openai/${modelId}`;
  return modelId;
}

export function buildRunnerCommandSpec({
  runner,
  model,
  effort,
  prompt,
  cwd,
  tmpDir = "",
  env = process.env,
  readOnly = false,
} = {}) {
  const normEffort = normalizeEffortForModel(model, effort).effort;
  const binPath = findBinaryInPath(RUNNER_BINARIES[runner] || runner, env);
  if (!binPath) {
    throw Object.assign(new Error(`외부 실행기(${runner})를 찾을 수 없습니다.`), { code: "ERR_RUNNER_UNAVAILABLE", runner });
  }
  if (runner === "codex") {
    const sandbox = readOnly ? "read-only" : "workspace-write";
    return {
      bin: binPath,
      args: [
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "-s", sandbox,
        "-C", resolve(cwd),
        "-m", model,
        "-c", `model_reasoning_effort="${normEffort}"`,
        "--color", "never",
        "--json",
        "-",
      ],
      stdinInput: String(prompt ?? ""),
    };
  }
  if (runner === "claude") {
    const args = [
      "-p",
      "--no-session-persistence",
      "--output-format", "json",
      "--model", model,
      "--effort", normEffort,
      "--permission-prompts", "none",
      "--dangerously-skip-permissions",
    ];
    if (readOnly) args.push("--disallowed-tools", "Edit,Write,MultiEdit,NotebookEdit");
    return {
      bin: binPath,
      args,
      stdinInput: String(prompt ?? ""),
    };
  }
  if (runner === "pi") {
    const args = [
      "-p",
      "--no-session",
      "--no-approve",
      "--mode", "json",
      "--model", toPiModelSlug(model),
      "--thinking", normEffort,
    ];
    if (readOnly) args.push("--tools", "read,bash,grep,find,ls");
    const rawPrompt = String(prompt ?? "");
    if (Buffer.byteLength(rawPrompt, "utf8") > 48 * 1024 && tmpDir) {
      const pFile = join(ensureDir(resolve(tmpDir), 0o700), "prompt.txt");
      writeFileAtomic(pFile, rawPrompt, 0o600);
      args.push("--", `@${pFile}`);
    } else {
      args.push("--", rawPrompt);
    }
    return { bin: binPath, args, stdinInput: "" };
  }
  if (runner === "agy") {
    const args = [
      "-p",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--output-format", "json",
      "--model", toAgyModelSlug(model, normEffort),
      "--effort", normEffort,
    ];
    return {
      bin: binPath,
      args,
      stdinInput: String(prompt ?? ""),
    };
  }
  throw Object.assign(new Error(`지원하지 않는 실행 통로입니다: ${runner}`), { code: "ERR_UNSUPPORTED_RUNNER", runner });
}

function classifyProviderFailure(status, stdout, stderr) {
  const blob = `${stderr || ""}\n${stdout || ""}`;
  if (/\b(?:400|safety|content[_\s-]?filter|policy\s+violation)\b/i.test(blob)) return "safety_filter_false_positive";
  if (/\b(?:429|rate[_\s-]?limit|quota|too\s+many\s+requests)\b/i.test(blob)) return "provider_rate_limit";
  if (/\b(?:502|503|504|overloaded|service\s+unavailable|ETIMEDOUT)\b/i.test(blob)) return "provider_transient";
  if (/\b(?:401|403|unauthorized|invalid[_\s-]?api[_\s-]?key)\b/i.test(blob)) return "provider_auth";
  return status === 0 ? null : "execution_error";
}

function extractFinalText(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return "";
  const direct = safeParseJson(trimmed, null);
  if (direct && typeof direct === "object") {
    if (typeof direct.result === "string") return direct.result;
    if (typeof direct.response === "string") return direct.response;
    if (typeof direct.output === "string") return direct.output;
    if (typeof direct.text === "string") return direct.text;
  }
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = safeParseJson(lines[i], null);
    if (!row || typeof row !== "object") continue;
    if (typeof row.result === "string") return row.result;
    if (typeof row.text === "string") return row.text;
    if (row.item?.text) return String(row.item.text);
  }
  return trimmed;
}

export async function runExternalWorker({
  runner,
  model,
  effort,
  prompt,
  cwd,
  runId = "",
  nodeId = "",
  tmpDir = "",
  timeoutMs = 300_000,
  readOnly = false,
  signal = null,
  env = process.env,
  customExecutor = null,
} = {}) {
  const startedAt = Date.now();
  const childEnv = buildSanitizedRunnerEnv(env, { runId, nodeId, tmpDir });
  if (typeof customExecutor === "function") {
    const res = await customExecutor({ runner, model, effort, prompt, cwd, runId, nodeId, tmpDir, readOnly, env: childEnv, signal });
    const status = res?.ok === false ? (res?.exitCode ?? 1) : 0;
    return {
      ok: res?.ok !== false,
      runner,
      model,
      effort,
      exitCode: status,
      timedOut: Boolean(res?.timedOut),
      failureKind: res?.failureKind ?? (res?.ok === false ? "execution_error" : null),
      output: String(res?.output ?? res?.summary ?? ""),
      rawStdout: String(res?.rawStdout ?? res?.output ?? ""),
      rawStderr: String(res?.rawStderr ?? res?.error ?? ""),
      durationMs: Date.now() - startedAt,
      meta: res?.meta ?? null,
    };
  }

  let spec;
  try {
    spec = buildRunnerCommandSpec({ runner, model, effort, prompt, cwd, tmpDir, env: childEnv, readOnly });
  } catch (err) {
    return {
      ok: false,
      runner,
      model,
      effort,
      exitCode: 127,
      timedOut: false,
      failureKind: err?.code === "ERR_RUNNER_UNAVAILABLE" ? "runner_unavailable" : "runner_config_error",
      output: "",
      rawStdout: "",
      rawStderr: String(err?.message ?? err),
      durationMs: Date.now() - startedAt,
    };
  }

  const res = await runSubprocessAsync(spec.bin, spec.args, {
    cwd: resolve(cwd),
    env: childEnv,
    input: spec.stdinInput,
    timeout: timeoutMs,
    maxBuffer: 12 * 1024 * 1024,
    signal,
  });

  const ok = !res.error && !res.signal && res.status === 0;
  const failureKind = ok
    ? null
    : (res.timedOut ? "timeout" : classifyProviderFailure(res.status, res.stdout, res.stderr));
  return {
    ok,
    runner,
    model,
    effort,
    exitCode: res.status ?? 1,
    timedOut: Boolean(res.timedOut),
    failureKind,
    output: extractFinalText(res.stdout),
    rawStdout: res.stdout,
    rawStderr: res.stderr || (res.error ? String(res.error.message ?? res.error) : ""),
    durationMs: Date.now() - startedAt,
  };
}
