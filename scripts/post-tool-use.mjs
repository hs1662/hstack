#!/usr/bin/env node
// Closes a ham oracle measurement with the success or failure the host reports. The output body is never read.
import { resolveEffectiveConversationKey } from "./governance/handoff-store.mjs";
import { recordShellTreeAfter } from "./governance/shell-tree.mjs";
import { treeOid } from "./ham/receipt.mjs";
import { latestPlan, recordOracleEnd } from "./ham/runs.mjs";
import { isDirectExecution, parseHookPayload, resolvePluginDataDir, runHookCli } from "./hook-io.mjs";

export function recordHamOracleEnd({ conversationId = "", cwd = "", toolUseId = "", ok, dataDir = resolvePluginDataDir() }) {
  if (!cwd) return false;
  try {
    const conversationKey = resolveEffectiveConversationKey(conversationId, cwd);
    // Only a pass needs the tree; failing to read it leaves null, which the receipt treats as stale.
    let tree = null;
    if (ok) {
      try { tree = treeOid(latestPlan(dataDir, conversationKey)?.root); } catch {}
    }
    return recordOracleEnd(dataDir, conversationKey, { toolUseId: String(toolUseId ?? ""), ok, tree });
  } catch {
    return false;
  }
}

// Closes the tree measurement PreToolUse opened for this call, whether the call passed or failed.
export function recordShellTreeEnd({ conversationId = "", cwd = "", toolUseId = "", unmeasurable = false, dataDir = resolvePluginDataDir() }) {
  if (!cwd) return false;
  return recordShellTreeAfter({ dataDir, conversationKey: resolveEffectiveConversationKey(conversationId, cwd), toolUseId, cwd, unmeasurable });
}

// Agy PostToolUse: `error` is present when the tool failed.
export function handlePostToolUse(stdinText, options = {}) {
  const payload = parseHookPayload(stdinText, "PostToolUse");
  const toolCall = payload?.toolCall;
  if (!payload || toolCall?.name !== "run_command") return {};
  const error = payload.error ?? payload.raw?.error;
  const call = {
    conversationId: typeof payload.conversationId === "string" ? payload.conversationId : "",
    cwd: typeof payload.cwd === "string" ? payload.cwd : "",
    toolUseId: toolCall.id ?? "",
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
  };
  recordHamOracleEnd({ ...call, ok: !(typeof error === "string" ? error.trim() : error) });
  recordShellTreeEnd(call);
  return {};
}

if (isDirectExecution(import.meta.url)) {
  runHookCli(handlePostToolUse);
}
