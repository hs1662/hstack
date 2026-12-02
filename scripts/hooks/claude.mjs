// 계층 3 훅: Claude Code 4대 이벤트 통합 어댑터 (SessionStart/UserPromptSubmit/PreToolUse/Stop)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "../core/io.mjs";
import { claudeContext, claudeDeny, HOSTS, normalizeHookInput } from "../host/host.mjs";
import { ANCHOR_KO_THINKING, UI_LABEL_TOOL_NAMES } from "../governance/constants.mjs";
import { loadProjectConfig } from "../governance/fact-ledger.mjs";
import { replaceTurnBaseline } from "../governance/tree-receipt.mjs";
import { handlePreInvocation } from "../prompt-router.mjs";
import { handlePreToolUse } from "../pre-tool-use.mjs";
import { handlePreToolGate } from "../pre-tool-gate.mjs";
import { handleStop } from "../stop.mjs";
const CLAUDE_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"]);
export function handleClaude(arg1, arg2, opts = {}) {
  // handleClaude(eventName, rawInput) 과 handleClaude(rawInput, eventName) 양방향 호출 시그니처 모두 지원
  let eventArg, rawInput;
  if (typeof arg1 === "string" && CLAUDE_EVENTS.has(arg1)) {
    eventArg = arg1; rawInput = arg2;
  } else {
    rawInput = arg1; eventArg = typeof arg2 === "string" ? arg2 : "";
  }
  const input = normalizeHookInput(rawInput, HOSTS.CLAUDE);
  const event = String(eventArg || input.eventName || "").trim();
  const hookOpts = opts.dataDir !== undefined ? { host: HOSTS.CLAUDE, dataDir: opts.dataDir } : { host: HOSTS.CLAUDE };
  if (event === "SessionStart") {
    const cfg = loadProjectConfig(input.cwd);
    return cfg.language === "ko" ? claudeContext("SessionStart", ANCHOR_KO_THINKING) : {};
  }
  if (event === "UserPromptSubmit") {
    const prompt = input.prompt ?? "";
    if (!prompt.includes("[hstack:doctor-probe]") && input.baselineKey && !prompt.trimStart().startsWith("<task-notification>")) {
      try {
        const dataDir = opts.dataDir ?? defaultDataDir();
        replaceTurnBaseline(input.baselineKey, input.cwd, dataDir, { turnKey: input.raw?.prompt_id ?? null, force: true });
      } catch {}
    }
    return handlePreInvocation(rawInput, hookOpts);
  }
  if (event === "PreToolUse") {
    if (UI_LABEL_TOOL_NAMES.has(input.toolName) || UI_LABEL_TOOL_NAMES.has(input.rawToolName)) {
      return handlePreToolUse(rawInput, hookOpts);
    }
    return handlePreToolGate(rawInput, hookOpts);
  }
  if (event === "Stop") {
    return handleStop(rawInput, hookOpts);
  }
  return {};
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const eventArg = process.argv[2] ?? "";
  const isPreTool = eventArg === "PreToolUse";
  runHookCli((raw) => {
    try {
      return handleClaude(eventArg, raw);
    } catch (err) {
      if (isPreTool) {
        return claudeDeny(`[hstack:훅오류차단] Claude PreToolUse 훅 처리 중 오류가 발생해 도구 실행을 차단했습니다: ${String(err?.message ?? err).slice(0, 140)}`);
      }
      return {};
    }
  }, { failClosedDeny: isPreTool, host: HOSTS.CLAUDE });
}
