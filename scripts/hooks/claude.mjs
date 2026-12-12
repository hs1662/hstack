// 계층 3 훅: Claude Code 4대 이벤트 통합 어댑터 (SessionStart/UserPromptSubmit/PreToolUse/Stop)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "../core/io.mjs";
import { claudeContext, HOSTS, normalizeHookInput } from "../host/host.mjs";
import { ANCHOR_KO_THINKING, DEFAULT_CONFIG, HAM_MODE_SESSION_CONTEXT, resolveEffectiveHamMode, SESSION_AUTONOMOUS_CONTRACT, UI_LABEL_TOOL_NAMES } from "../governance/constants.mjs";
import { loadProjectConfig } from "../governance/fact-ledger.mjs";
import { formatNativeDoctorDriftNotice } from "../governance/native-harness.mjs";
import { maybeRunThrottledStorageGc, replaceTurnBaseline } from "../governance/tree-receipt.mjs";
import { inspectTreeSealStatus } from "../loop2/scope.mjs";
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
  const hookOpts = {
    host: HOSTS.CLAUDE,
    ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  };
  if (event === "SessionStart") {
    try {
      maybeRunThrottledStorageGc({
        ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
        activeBaselineKey: input.baselineKey || input.conversationId || null,
      });
    } catch {}
    const env = opts.env ?? process.env;
    const isWorker = Boolean(input.rootConversationId && input.conversationId && input.conversationId !== input.rootConversationId);
    const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
    const parts = [];
    if (cfg.language === "ko") parts.push(ANCHOR_KO_THINKING);
    parts.push(SESSION_AUTONOMOUS_CONTRACT);
    if (!isWorker && resolveEffectiveHamMode(cfg, env) !== "off") parts.push(HAM_MODE_SESSION_CONTEXT);
    try {
      const driftNotice = formatNativeDoctorDriftNotice({
        root: input.cwd,
        env: opts.env ?? process.env,
        config: cfg,
      });
      if (driftNotice) parts.push(driftNotice);
    } catch {}
    try {
      const st = inspectTreeSealStatus(input.cwd);
      if (st.sealed && st.allHashesMatch) {
        parts.push(`[봉인 상태] .hstack/seal.json 검증 해시 일치(${st.auditableCount}개 모듈) — 개방형 점검 시 실행 실패(Red) 재현 증거 없는 추측성 수정 금지.`);
      }
    } catch {}
    return claudeContext("SessionStart", parts.join("\n"));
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
  runHookCli((raw) => handleClaude(eventArg, raw), { failClosedDeny: isPreTool, host: HOSTS.CLAUDE });
}
