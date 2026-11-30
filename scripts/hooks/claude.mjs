import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXEC_TOOL_NAMES } from "../governance/constants.mjs";
import { readFactLedgerAndSteps } from "../governance/fact-ledger.mjs";
import { recordShellExecEnd, recordShellExecStart, resolveEffectiveConversationKey } from "../governance/handoff-store.mjs";
import { isDirectExecution, parseHookPayload, resolvePluginDataDir, runHookCli, withTranscriptHost } from "../hook-io.mjs";
import { formatHookResponse, normalizeHookEvent, resolveHostPaths } from "../host/host-adapter.mjs";
import { claudeDeny } from "../host/hook-response.mjs";
import { checkRealtimeThrashing, handlePostInvocation } from "../post-invocation.mjs";
import { recordHamOracleEnd, recordShellTreeEnd } from "../post-tool-use.mjs";
import { handlePreToolGate } from "../pre-tool-gate.mjs";
import { handlePreInvocation } from "../prompt-router.mjs";
import { handleStop } from "../stop.mjs";
import { PRE_TOOL_USE_UI_TOOLS, decidePreToolUseAction } from "../transcript.mjs";

function evaluate(event) {
  const text = JSON.stringify(event);
  switch (event.hookEventName) {
    case "SessionStart": {
      const rules = readFileSync(join(resolveHostPaths(event.host).pluginRoot, "rules", "AGENTS.md"), "utf8");
      return { injectSteps: [{ systemMessage: { systemMessage: rules } }] };
    }
    case "PreInvocation": return handlePreInvocation(text);
    case "PreToolUse": {
      if (!event.toolCall) return {};
      if (!PRE_TOOL_USE_UI_TOOLS.has(event.toolCall.name)) {
        let started = false;
        const startExec = (res) => {
          if (started || res.decision === "deny" || !EXEC_TOOL_NAMES.has(event.toolCall.name) || !event.cwd) return;
          started = true;
          recordShellExecStart({
            conversationId: resolveEffectiveConversationKey(event.conversationId ?? "", event.cwd),
            cwd: event.cwd,
            toolCall: event.toolCall,
            rawToolName: event.raw?.tool_name ?? "",
            dataDir: resolvePluginDataDir(),
          });
        };
        const res = handlePreToolGate(text, { beforeShellTree: startExec });
        startExec(res);
        return res;
      }
      const { ledger, steps } = readFactLedgerAndSteps(event.transcriptPath, event.cwd);
      const decision = decidePreToolUseAction(event.toolCall, steps, { transcriptAvailable: ledger.transcriptAvailable });
      return { decision: decision.action, reason: decision.message };
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      if (event.toolCall && EXEC_TOOL_NAMES.has(event.toolCall.name) && event.cwd) {
        const dataDir = resolvePluginDataDir();
        // Exec bookkeeping runs before the tree measurements, so a slow measurement cannot time the hook out ahead of it.
        recordShellExecEnd({
          conversationId: resolveEffectiveConversationKey(event.conversationId ?? "", event.cwd),
          cwd: event.cwd,
          dataDir,
        });
        const response = event.raw.tool_response;
        // Ctrl+B fires PostToolUse while the command still runs, so neither its result nor the tree at this moment is final.
        const backgrounded = Boolean(response?.backgroundTaskId || response?.backgroundedByUser);
        const failed =
          event.hookEventName === "PostToolUseFailure" ||
          response?.interrupted === true ||
          (Number.isInteger(response?.exitCode) && response.exitCode !== 0);
        // Claude reports a failed shell call as PostToolUseFailure; an interrupted call is not a pass either.
        recordHamOracleEnd({
          conversationId: event.conversationId ?? "", cwd: event.cwd, toolUseId: event.raw.tool_use_id ?? "",
          ok: !failed && !backgrounded,
          dataDir,
        });
        recordShellTreeEnd({ conversationId: event.conversationId ?? "", cwd: event.cwd, toolUseId: event.raw.tool_use_id ?? "",
          unmeasurable: backgrounded, dataDir });
        if (failed && !backgrounded && event.transcriptPath) {
          const command = typeof event.toolCall.args?.CommandLine === "string"
            ? event.toolCall.args.CommandLine
            : typeof event.toolCall.args?.command === "string"
              ? event.toolCall.args.command
              : "";
          const advisory = checkRealtimeThrashing({
            conversationId: event.conversationId ?? "",
            cwd: event.cwd,
            transcriptPath: event.transcriptPath,
            dataDir,
            toolUseId: event.raw.tool_use_id ?? "",
            failedCommand: command,
            failedExecution: true,
          });
          if (advisory) {
            return { injectSteps: [{ systemMessage: { systemMessage: advisory } }] };
          }
        }
      }
      return {};
    }
    case "Stop":
      if (event.continuationActive) return {};
      return { ...handleStop(text), ...handlePostInvocation(JSON.stringify({ ...event, hookEventName: "PostInvocation" })) };
    default: return {};
  }
}

export function handleClaude(stdin, expectedEvent) {
  const raw = parseHookPayload(stdin);
  // A tool call whose payload cannot be read is refused; every other event stays fail-open.
  if (!raw && expectedEvent === "PreToolUse") return claudeDeny("도구 호출 입력을 읽지 못했습니다.");
  if (expectedEvent && expectedEvent !== raw?.hook_event_name) return {};
  const event = normalizeHookEvent("claude-code", raw);
  return event ? withTranscriptHost(event.host, () => formatHookResponse(event, evaluate(event))) : {};
}

if (isDirectExecution(import.meta.url)) {
  const expected = process.argv[2];
  runHookCli(stdin => handleClaude(stdin, expected), expected === "PreToolUse"
    ? claudeDeny("도구 호출을 확인하는 중 오류가 발생했습니다.") : {});
}
