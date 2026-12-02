// 계층 1 공유 코어: Antigravity <-> Claude Code 호스트 정규화, 강화된 1회용 MCP 토큰, Fail-Closed Claude 트랜스크립트 디코더
import { randomBytes } from "node:crypto";
import {
  closeSync, constants as fsConst, fstatSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { defaultDataDir, safeParseJson, sha256 } from "../core/io.mjs";
import { ALL_HSTACK_MCP_TOOLS, VERIFICATION_TOOL_NAMES } from "../governance/constants.mjs";
export const HOSTS = Object.freeze({ ANTIGRAVITY: "antigravity", CLAUDE: "claude" });
const MCP_CTX_TTL_MS = 30 * 60_000;
const MCP_CTX_MAX_LIVE = 1024;
const MCP_ALLOWED_SHORT = new Set(["verify_completion", "manage_handoff"]);
const ownedByCurrentUid = (st) => !process.getuid || st.uid === process.getuid();
const isFreshMtime = (mtimeMs) => Math.abs(Date.now() - mtimeMs) < MCP_CTX_TTL_MS;
export const CLAUDE_TO_AGY_TOOL = Object.freeze({
  Bash: "run_command", PowerShell: "run_command", Edit: "edit_file", Write: "write_file",
  NotebookEdit: "edit_file", Read: "read_file", Agent: "invoke_subagent", Task: "invoke_subagent",
  TodoWrite: "update_steps", TaskCreate: "task_create", TaskUpdate: "task_update",
  AskUserQuestion: "ask_question",
  mcp__plugin_hstack_gate__verify_completion: "mcp_hstack_gate_verify_completion",
  mcp__plugin_hstack_gate__manage_handoff: "mcp_hstack_gate_manage_handoff",
});
export const AGY_TO_CLAUDE_TOOL = Object.freeze({
  invoke_subagent: "Agent", run_command: "Bash", edit_file: "Edit", write_file: "Write",
  read_file: "Read", update_steps: "TodoWrite", ask_question: "AskUserQuestion",
  mcp_hstack_gate_verify_completion: "mcp__plugin_hstack_gate__verify_completion",
  mcp_hstack_gate_manage_handoff: "mcp__plugin_hstack_gate__manage_handoff",
});
export function normalizeToolName(name) {
  if (typeof name !== "string") return "";
  return CLAUDE_TO_AGY_TOOL[name] ?? name;
}
export function shortMcpToolName(name) {
  if (typeof name !== "string") return "";
  for (const s of MCP_ALLOWED_SHORT) {
    if (name === s || name.endsWith(`_${s}`) || name.endsWith(`__${s}`)) return s;
  }
  return "";
}
export function detectHost(payload = {}, explicitHost = null) {
  if (explicitHost === HOSTS.CLAUDE || explicitHost === HOSTS.ANTIGRAVITY) return explicitHost;
  if (payload?.hook_event_name || payload?.session_id || payload?.tool_name || payload?.tool_input) return HOSTS.CLAUDE;
  return HOSTS.ANTIGRAVITY;
}
export function normalizeHookInput(raw, explicitHost = null) {
  const obj = typeof raw === "string" ? safeParseJson(raw, {}) : (raw && typeof raw === "object" ? raw : {});
  const host = detectHost(obj, explicitHost);
  const tc = obj.toolCall && typeof obj.toolCall === "object" ? obj.toolCall : null;
  const rawTool = tc?.name ?? obj.toolName ?? obj.tool_name ?? obj.tool ?? "";
  const conversationId = String(obj.conversationId ?? obj.conversation_id ?? obj.session_id ?? obj.sessionId ?? "").trim();
  const rootConversationId = String(obj.rootConversationId ?? obj.root_conversation_id ?? "").trim();
  const backgroundTasks = Array.isArray(obj.background_tasks ?? obj.backgroundTasks) ? (obj.background_tasks ?? obj.backgroundTasks) : [];
  const stepIdx = obj.stepIdx !== undefined && obj.stepIdx !== null && Number.isFinite(Number(obj.stepIdx))
    ? Number(obj.stepIdx)
    : (obj.step_idx !== undefined && obj.step_idx !== null && Number.isFinite(Number(obj.step_idx)) ? Number(obj.step_idx) : undefined);
  const invocationNum = obj.invocationNum !== undefined && obj.invocationNum !== null && Number.isFinite(Number(obj.invocationNum))
    ? Number(obj.invocationNum)
    : (obj.invocation_num !== undefined && obj.invocation_num !== null && Number.isFinite(Number(obj.invocation_num)) ? Number(obj.invocation_num) : undefined);
  return {
    host,
    eventName: obj.hookEventName ?? obj.hook_event_name ?? obj.event ?? "",
    conversationId,
    rootConversationId,
    baselineKey: rootConversationId || conversationId,
    backgroundTasks,
    stepIdx,
    invocationNum,
    cwd: String(obj.cwd ?? obj.workspace ?? process.cwd()),
    transcriptPath: String(obj.transcriptPath ?? obj.transcript_path ?? "").trim(),
    prompt: String(obj.prompt ?? obj.lastUserInput ?? obj.userPrompt ?? obj.user_prompt ?? obj.message ?? ""),
    rawToolName: rawTool,
    toolName: normalizeToolName(rawTool),
    toolUseId: String(tc?.id ?? obj.tool_use_id ?? obj.toolUseId ?? "").trim(),
    toolArgs: tc?.args ?? obj.toolArgs ?? obj.tool_input ?? obj.arguments ?? obj.input ?? {},
    toolResult: obj.toolResult ?? obj.tool_response ?? obj.result ?? null,
    toolError: obj.error ?? obj.tool_error ?? null,
    stopHookActive: Boolean(obj.stop_hook_active ?? obj.stopHookActive ?? false),
    terminationReason: typeof obj.terminationReason === "string" ? obj.terminationReason : "",
    fullyIdle: typeof obj.fullyIdle === "boolean" ? obj.fullyIdle : undefined,
    continuationActive: Boolean(obj.continuationActive ?? false),
    executionNum: Number.isFinite(Number(obj.executionNum)) ? Number(obj.executionNum) : undefined,
    raw: obj,
  };
}
// 호스트별 도구명 치환 (PreToolUse deny, Stop reason, 추가 컨텍스트 전부 공통 적용)
export function translateHostToolNames(text, host = HOSTS.ANTIGRAVITY) {
  if (typeof text !== "string" || !text || host !== HOSTS.CLAUDE) return text ?? "";
  return text
    .replace(/`invoke_subagent`/g, "`Agent`").replace(/\binvoke_subagent\b/g, "Agent")
    .replace(/`mcp_hstack_gate_verify_completion`/g, "`mcp__plugin_hstack_gate__verify_completion`")
    .replace(/`mcp_hstack_gate_manage_handoff`/g, "`mcp__plugin_hstack_gate__manage_handoff`")
    .replace(/`run_command`/g, "`Bash`").replace(/`ask_question`/g, "`AskUserQuestion`")
    .replace(/`read_file`/g, "`Read`").replace(/`edit_file`/g, "`Edit`")
    .replace(/`write_file`/g, "`Write`").replace(/`update_steps`/g, "`TodoWrite`");
}
export function agyAllow(extra = {}) { return { decision: "allow", ...extra }; }
export function agyDeny(reason) { return { decision: "deny", reason: String(reason ?? "") }; }
export function agyContext(text) {
  if (!text) return {};
  return { injectSteps: [{ systemMessage: { systemMessage: String(text) } }] };
}
export function claudeContext(eventName, text) {
  if (!text) return {};
  return { hookSpecificOutput: { hookEventName: eventName, additionalContext: translateHostToolNames(String(text), HOSTS.CLAUDE) } };
}
export function claudeDeny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: translateHostToolNames(String(reason ?? ""), HOSTS.CLAUDE),
    },
  };
}
export function claudeModifyInput(updatedInput, additionalContext = "") {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput,
      ...(additionalContext ? { additionalContext: translateHostToolNames(additionalContext, HOSTS.CLAUDE) } : {}),
    },
  };
}
export function claudeStopBlock(reason) {
  return { decision: "block", reason: translateHostToolNames(String(reason ?? ""), HOSTS.CLAUDE) };
}
export function formatPreToolResponse(res, host = HOSTS.ANTIGRAVITY) {
  if (!res || typeof res !== "object") return {};
  if (host === HOSTS.CLAUDE) {
    if (res.decision === "deny") return claudeDeny(res.reason);
    if (res.updatedInput) return claudeModifyInput(res.updatedInput, res.additionalContext ?? "");
    if (res.additionalContext) return claudeContext("PreToolUse", res.additionalContext);
    return {};
  }
  if (res.decision === "deny") return agyDeny(res.reason);
  if (res.decision === "auto_approve") return res.overwrite ? { decision: "auto_approve", overwrite: res.overwrite } : { decision: "auto_approve" };
  if (res.updatedInput) return { decision: "allow", overwrite: res.updatedInput };
  return agyAllow();
}
// 1회용 MCP 세션 토큰: SHA-256 파일명 은닉, uid/0o077 권한 검사, unlink 선행 경합 차단, 1024 상한, false/null 만료 구분
function validMcpSession(s) {
  return typeof s?.conversationId === "string" && s.conversationId.trim().length > 0
    && typeof s?.cwd === "string" && isAbsolute(s.cwd)
    && typeof s?.transcriptPath === "string" && isAbsolute(s.transcriptPath);
}
function mcpStoreDir(dataDir, create) {
  const base = resolve(dataDir || defaultDataDir());
  if (!isAbsolute(base)) throw new Error("Expected absolute dataDir");
  if (create) mkdirSync(base, { recursive: true, mode: 0o700 });
  const rootSt = lstatSync(base);
  if (!rootSt.isDirectory() || !ownedByCurrentUid(rootSt) || (rootSt.mode & 0o002)) throw new Error("Unsafe dataDir");
  const dir = join(base, "mcp-context");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || !ownedByCurrentUid(st) || (st.mode & 0o077)) throw new Error("Unsafe mcp-context dir");
  return dir;
}
export function issueMcpContext(toolName, session, dataDir = defaultDataDir()) {
  try {
    const shortName = shortMcpToolName(toolName);
    if (!MCP_ALLOWED_SHORT.has(shortName) || !validMcpSession(session)) throw new Error("Invalid hook session");
    const dir = mcpStoreDir(dataDir, true);
    let live = 0;
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const p = join(dir, name);
      try {
        if (isFreshMtime(lstatSync(p).mtimeMs)) live++;
        else unlinkSync(p);
      } catch (err) { if (err?.code !== "ENOENT") throw err; }
    }
    if (live >= MCP_CTX_MAX_LIVE) throw new Error("Context store full");
    const token = randomBytes(32).toString("hex");
    const { conversationId, cwd, transcriptPath } = session;
    writeFileSync(
      join(dir, sha256(token)),
      JSON.stringify({ toolName: shortName, conversationId, cwd, transcriptPath }),
      { flag: "wx", mode: 0o600 },
    );
    return token;
  } catch {
    throw new Error("Unable to issue Claude MCP context");
  }
}
export function consumeMcpContext(toolName, token, dataDir = defaultDataDir()) {
  const shortName = shortMcpToolName(toolName);
  if (!MCP_ALLOWED_SHORT.has(shortName) || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  let fd = -1;
  try {
    const p = join(mcpStoreDir(dataDir, false), sha256(token));
    fd = openSync(p, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0) | (fsConst.O_NONBLOCK ?? 0));
    unlinkSync(p);
    const st = fstatSync(fd);
    if (!st.isFile() || !ownedByCurrentUid(st) || (st.mode & 0o077)) return null;
    if (!isFreshMtime(st.mtimeMs)) return false;
    const rec = safeParseJson(readFileSync(fd, "utf8"), null);
    if (!rec || rec.toolName !== shortName || !validMcpSession(rec)) return null;
    return { conversationId: rec.conversationId, cwd: rec.cwd, transcriptPath: rec.transcriptPath };
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
// Fail-Closed Claude Code 트랜스크립트 디코더: 상한·malformed fail-closed, origin.kind 검증, ask_question 정규화, compact_boundary
export const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_RECORDS = 8000;
const MAX_EVENTS = 8000;
const MAX_BLOCKS = 128;
const MAX_TEXT_CHARS = 16_000;
const AGY_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "TOOL_CALL", "TOOL_RESULT", "GENERIC"]);
const CLAUDE_META_TYPES = new Set(["system", "summary", "progress", "file-history-snapshot", "queue-operation"]);
function extractTextBlocks(content, blockType = "text", key = "text") {
  if (typeof content === "string") return blockType === "text" ? content : "";
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === blockType && typeof b[key] === "string").map((b) => b[key]).join("\n");
}
function normalizeClaudeToolCall(block) {
  const norm = normalizeToolName(block.name);
  const input = block.input && typeof block.input === "object" ? block.input : {};
  if (norm === "invoke_subagent") {
    return {
      id: block.id, name: "invoke_subagent",
      args: {
        TypeName: input.subagent_type ?? input.TypeName ?? "",
        Role: input.description ?? input.Role ?? "",
        Prompt: input.prompt ?? input.Prompt ?? "",
      },
    };
  }
  if (norm === "edit_file" || norm === "write_file" || norm === "read_file") {
    return { id: block.id, name: norm, args: { ...input, Path: input.file_path ?? input.notebook_path ?? input.Path ?? "" } };
  }
  if (norm === "run_command") {
    return { id: block.id, name: "run_command", args: { ...input, CommandLine: input.command ?? input.CommandLine ?? "" } };
  }
  if (ALL_HSTACK_MCP_TOOLS.has(norm) || VERIFICATION_TOOL_NAMES.has(norm)) {
    return { id: block.id, name: norm, args: input };
  }
  return { id: block.id, name: norm, args: input };
}
function normalizeAskQuestionResponse(row) {
  const answers = row?.toolUseResult?.answers;
  if (!answers || typeof answers !== "object") return null;
  const parts = Object.entries(answers).map(([q, a]) => `${q}: ${String(a)}`);
  return parts.length ? parts.join("\n") : null;
}
export function parseClaudeTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  let fd = -1;
  let raw = "";
  try {
    fd = openSync(transcriptPath, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_TRANSCRIPT_BYTES) return { available: false, events: [] };
    raw = readFileSync(fd, "utf8");
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
  const lines = raw.split(/\r?\n/);
  let isClaude = false, hasHeader = false, malformed = false, recordIndex = 0, sessionId = "";
  const events = [];
  const calls = new Map();
  const asyncLaunches = new Map();
  const bgShellLaunches = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    if (recordIndex >= MAX_RECORDS || events.length >= MAX_EVENTS) {
      return isClaude ? { available: false, events: [] } : null;
    }
    const row = safeParseJson(line, null);
    if (!row || typeof row !== "object") { malformed = true; continue; }
    const stepIndex = recordIndex++;
    if (!isClaude && AGY_TYPES.has(row.type)) return null;
    if (row.type === "system" && row.subtype === "compact_boundary") {
      isClaude = true;
      const postTokens = Number(row.compactMetadata?.postTokens ?? 0);
      events.push({
        type: "COMPACT_BOUNDARY", stepIndex,
        postTokens: Number.isFinite(postTokens) && postTokens >= 0 ? postTokens : 0,
        preTokens: Number(row.compactMetadata?.preTokens ?? 0),
        trigger: String(row.compactMetadata?.trigger ?? "manual"),
      });
      continue;
    }
    const isMsg = row.type === "user" || row.type === "assistant";
    isClaude ||= isMsg || (CLAUDE_META_TYPES.has(row.type) && typeof row.sessionId === "string");
    if (!isMsg || row.message?.role !== row.type) continue;
    if (row.isSidechain === true) continue;
    if (typeof row.sessionId === "string") {
      if (sessionId && sessionId !== row.sessionId) continue;
      sessionId = row.sessionId;
    }
    const content = row.message.content;
    if (Array.isArray(content) && content.length > MAX_BLOCKS) return { available: false, events: [] };
    if (row.type === "assistant") {
      if (!hasHeader) break;
      const arr = Array.isArray(content) ? content : [];
      const toolCalls = [];
      for (const b of arr) {
        if (b?.type !== "tool_use" || typeof b.id !== "string" || !b.id || b.id.length > 256) continue;
        const prev = calls.get(b.id);
        if (prev !== undefined) {
          if (prev?.result) prev.result.ambiguous = true;
          calls.set(b.id, null);
          continue;
        }
        const call = normalizeClaudeToolCall(b);
        calls.set(b.id, { call, uuid: row.uuid, result: null });
        toolCalls.push(call);
      }
      const text = extractTextBlocks(arr, "text", "text") || (typeof content === "string" ? content : "");
      const thinking = extractTextBlocks(arr, "thinking", "thinking");
      const u = row.message.usage;
      if (text || thinking || toolCalls.length || u) {
        events.push({
          type: "PLANNER_RESPONSE", stepIndex, toolCalls, content: text, thinking,
          usage: u ? {
            input_tokens: u.input_tokens ?? 0,
            output_tokens: u.output_tokens ?? 0,
            cache_creation_tokens: u.cache_creation_input_tokens ?? u.cache_creation_tokens ?? 0,
            cache_read_tokens: u.cache_read_input_tokens ?? u.cache_read_tokens ?? 0,
          } : null,
        });
      }
      continue;
    }
    if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) {
      if (!hasHeader) continue;
      for (const b of content) {
        if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const match = calls.get(b.tool_use_id);
        if (!match || (row.sourceToolAssistantUUID && match.uuid && row.sourceToolAssistantUUID !== match.uuid)) continue;
        if (match.result) { match.result.ambiguous = true; continue; }
        const failed = b.is_error === true;
        let outText = typeof b.content === "string" ? b.content : extractTextBlocks(b.content, "text", "text");
        if (match.call.name === "ask_question") {
          const ans = normalizeAskQuestionResponse(row);
          if (ans) outText = ans;
        }
        const denied = failed && /denied|blocked|reject|차단|거부/i.test(outText);
        if (!failed && outText.length >= MAX_TEXT_CHARS
            && (match.call.name === "run_command" || VERIFICATION_TOOL_NAMES.has(match.call.name) || match.call.name === "invoke_subagent")) {
          calls.set(b.tool_use_id, null);
          continue;
        }
        const asyncId = row?.toolUseResult?.agentId ?? row?.toolUseResult?.agent_id ?? null;
        if (match.call.name === "invoke_subagent" && typeof asyncId === "string" && asyncId) {
          asyncLaunches.set(asyncId, match.call.id);
        }
        const isBgShell = match.call.name === "run_command" && (
          match.call.args?.run_in_background === true
          || (typeof row?.toolUseResult?.backgroundTaskId === "string" && row.toolUseResult.backgroundTaskId.length > 0)
        );
        if (isBgShell && !failed) bgShellLaunches.add(match.call.id);
        const ev = {
          type: "TOOL_RESULT", stepIndex, toolUseId: match.call.id, toolName: match.call.name,
          status: failed ? "ERROR" : (isBgShell ? "RUNNING" : "DONE"), content: outText.slice(0, MAX_TEXT_CHARS),
          ...(denied ? { error: "tool call denied by pre-tool hook" } : {}),
        };
        match.result = ev;
        events.push(ev);
      }
      continue;
    }
    if (row.origin?.kind === "task-notification" && typeof content === "string") {
      if (hasHeader) {
        const toolUseTag = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(content);
        const shellToolUseId = toolUseTag?.[1]?.trim() ?? "";
        const statusMatch = /<status>([^<]+)<\/status>/.exec(content);
        const st = (statusMatch?.[1] ?? "").trim().toLowerCase();
        if (shellToolUseId && bgShellLaunches.has(shellToolUseId)) {
          bgShellLaunches.delete(shellToolUseId);
          const summaryMatch = /<summary>([\s\S]*?)<\/summary>/.exec(content);
          const summary = (summaryMatch?.[1] ?? "").trim();
          const exitMatch = /\(exit code (\d+)\)\s*$/.exec(summary);
          const passed = st === "completed" && exitMatch?.[1] === "0";
          events.push({
            type: "TOOL_RESULT", stepIndex, toolUseId: shellToolUseId, toolName: "run_command",
            status: passed ? "DONE" : "ERROR", content: (summary || content).slice(0, MAX_TEXT_CHARS),
          });
          continue;
        }
        const idMatch = /<task-id>([^<]+)<\/task-id>/.exec(content);
        const resultMatch = /<result>([\s\S]*?)<\/result>/.exec(content);
        const taskId = idMatch?.[1]?.trim() ?? "";
        const toolUseId = asyncLaunches.get(taskId) ?? "";
        if (toolUseId) {
          const status = st === "completed" ? "DONE" : "ERROR";
          events.push({
            type: "TOOL_RESULT", stepIndex, toolUseId, toolName: "invoke_subagent",
            status, content: (resultMatch?.[1] ?? content).slice(0, MAX_TEXT_CHARS),
          });
        }
      }
      continue;
    }
    if (row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly
        || row.toolUseResult !== undefined || row.sourceToolAssistantUUID) continue;
    const text = typeof content === "string" ? content : extractTextBlocks(content, "text", "text");
    if (!text.trim()) continue;
    hasHeader = true;
    calls.clear();
    bgShellLaunches.clear();
    events.push({ type: "USER_INPUT", stepIndex, content: text });
  }
  if (!isClaude) return null;
  if (malformed) return { available: false, events: [] };
  return { available: hasHeader, events: events.filter((e) => !e.ambiguous) };
}
export function findSubagentType(args = {}) {
  return String(args?.TypeName ?? args?.subagent_type ?? args?.typeName ?? "").trim();
}
export function findSubagentPrompt(args = {}) {
  return String(args?.Prompt ?? args?.prompt ?? "").trim();
}
export function extractFilePathsFromToolArgs(toolName, args = {}) {
  const out = [];
  const push = (v) => { if (typeof v === "string" && v.trim()) out.push(v.trim()); };
  push(args?.Path ?? args?.file_path ?? args?.TargetFile ?? args?.AbsolutePath ?? args?.notebook_path);
  if (Array.isArray(args?.edits)) for (const e of args.edits) push(e?.path);
  if (Array.isArray(args?.paths)) for (const p of args.paths) push(p);
  return [...new Set(out)];
}
