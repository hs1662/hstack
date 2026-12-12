// 계층 1 공유 코어: 양 호스트(Antigravity <-> Claude) 정규화, 1회용 MCP 토큰, Fail-Closed Claude 트랜스크립트 디코더
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConst, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { defaultDataDir, safeParseJson, sha256 } from "../core/io.mjs";
import { RESERVED_KEYS } from "../governance/constants.mjs";

export const HOSTS = Object.freeze({ ANTIGRAVITY: "antigravity", CLAUDE: "claude" });
export const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MCP_CTX_TTL_MS = 30 * 60_000, MCP_ALLOWED = new Set(["verify_completion", "manage_handoff", "manage_squad", "manage_ulw"]);
const owned = (st) => !process.getuid || st.uid === process.getuid();
export const CLAUDE_TO_AGY_TOOL = Object.freeze({
  Bash: "run_command", PowerShell: "run_command", Edit: "edit_file", MultiEdit: "edit_file", Write: "write_file", NotebookEdit: "edit_file",
  Read: "read_file", Agent: "invoke_subagent", Task: "invoke_subagent", TodoWrite: "update_steps", TaskCreate: "task_create", TaskUpdate: "task_update", AskUserQuestion: "ask_question",
  mcp__plugin_hstack_gate__verify_completion: "mcp_hstack_gate_verify_completion", mcp__plugin_hstack_gate__manage_handoff: "mcp_hstack_gate_manage_handoff", mcp__plugin_hstack_gate__manage_squad: "mcp_hstack_gate_manage_squad", mcp__plugin_hstack_gate__manage_ulw: "mcp_hstack_gate_manage_ulw",
});
export const AGY_TO_CLAUDE_TOOL = Object.freeze({
  invoke_subagent: "Agent", run_command: "Bash", edit_file: "Edit", write_file: "Write", read_file: "Read", update_steps: "TodoWrite", todo_write: "TodoWrite",
  task_create: "TaskCreate", task_update: "TaskUpdate", ask_question: "AskUserQuestion",
  mcp_hstack_gate_verify_completion: "mcp__plugin_hstack_gate__verify_completion", mcp_hstack_gate_manage_handoff: "mcp__plugin_hstack_gate__manage_handoff", mcp_hstack_gate_manage_squad: "mcp__plugin_hstack_gate__manage_squad", mcp_hstack_gate_manage_ulw: "mcp__plugin_hstack_gate__manage_ulw",
});
const RAW_KEYS = new Set(["Content", "content", "CodeContent", "Target", "target", "Replacement", "replacement", "TargetContent", "ReplacementContent", "old_string", "new_string", "new_source", "CommandLine", "command", "Prompt", "prompt"]);
const BOOL_KEYS = new Set(["dryRun", "Append", "append", "Overwrite", "overwrite", "run_in_background", "bestEffort", "diff"]);

export function unwrapArgs(args) {
  const src = typeof args === "string" ? safeParseJson(args, {}) : args;
  if (!src || typeof src !== "object" || Array.isArray(src)) return {};
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (RESERVED_KEYS.has(k)) continue;
    if (typeof v === "string") {
      if (BOOL_KEYS.has(k)) {
        const s = v.startsWith('"') && v.endsWith('"') ? safeParseJson(v, v) : v;
        if (s === "true" || s === true) { out[k] = true; continue; }
        if (s === "false" || s === false) { out[k] = false; continue; }
      }
      if (v.length >= 2) {
        const f = v[0], l = v[v.length - 1];
        if (RAW_KEYS.has(k)) { out[k] = (f === '"' && l === '"') ? (typeof safeParseJson(v, null) === "string" ? safeParseJson(v, v) : v) : v; continue; }
        if ((f === '"' && l === '"') || (f === "[" && l === "]") || (f === "{" && l === "}")) {
          const p = safeParseJson(v, null);
          if (p !== null) { out[k] = p; continue; }
        }
      }
    }
    out[k] = v;
  }
  return out;
}
export const normalizeToolName = (name) => (typeof name === "string" ? (CLAUDE_TO_AGY_TOOL[name] ?? name) : "");
export function unwrapLazyMcpCall(rawToolName, rawArgs = {}) {
  const norm = normalizeToolName(rawToolName), unwrapped = unwrapArgs(rawArgs);
  if (norm !== "call_mcp_tool") return { toolName: norm, toolArgs: unwrapped, isLazyMcpWrapper: false };
  const srv = String(unwrapped.ServerName ?? unwrapped.server_name ?? unwrapped.serverName ?? "").trim();
  const tool = String(unwrapped.ToolName ?? unwrapped.tool_name ?? unwrapped.toolName ?? "").trim();
  return { toolName: normalizeToolName(srv && tool ? `mcp_${srv}_${tool}` : norm), toolArgs: unwrapArgs(unwrapped.Arguments ?? unwrapped.arguments ?? {}), isLazyMcpWrapper: Boolean(srv && tool) };
}
export function shortMcpToolName(name) {
  if (typeof name !== "string") return "";
  for (const s of MCP_ALLOWED) if (name === s || name.endsWith(`_${s}`) || name.endsWith(`__${s}`)) return s;
  return "";
}
export function detectHost(p = {}, explicit = null) {
  if (explicit === HOSTS.CLAUDE || explicit === HOSTS.ANTIGRAVITY) return explicit;
  if (p?.conversationId || p?.conversation_id || p?.hookEventName || p?.toolCall) return HOSTS.ANTIGRAVITY;
  if (p?.hook_event_name || p?.session_id || p?.tool_name || p?.tool_input) return HOSTS.CLAUDE;
  return HOSTS.ANTIGRAVITY;
}
const optNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined));
export function normalizeHookInput(raw, explicitHost = null) {
  const parsed = typeof raw === "string" ? safeParseJson(raw, {}) : raw;
  const o = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const host = detectHost(o, explicitHost), tc = o.toolCall && typeof o.toolCall === "object" ? o.toolCall : null;
  const rawTool = tc?.name ?? o.toolName ?? o.tool_name ?? o.tool ?? "";
  const conversationId = String(o.conversationId ?? o.conversation_id ?? o.session_id ?? o.sessionId ?? "").trim();
  const rootConversationId = String(o.rootConversationId ?? o.root_conversation_id ?? "").trim();
  const lazy = unwrapLazyMcpCall(rawTool, tc?.args ?? o.toolArgs ?? o.tool_input ?? o.arguments ?? o.input ?? {});
  const wsPath = Array.isArray(o.workspacePaths) && typeof o.workspacePaths[0] === "string" ? o.workspacePaths[0].trim() : undefined;
  return {
    host, eventName: o.hookEventName ?? o.hook_event_name ?? o.event ?? "", conversationId, rootConversationId,
    baselineKey: rootConversationId || conversationId,
    backgroundTasks: Array.isArray(o.background_tasks ?? o.backgroundTasks) ? (o.background_tasks ?? o.backgroundTasks) : [],
    stepIdx: optNum(o.stepIdx) ?? optNum(o.step_idx), invocationNum: optNum(o.invocationNum) ?? optNum(o.invocation_num),
    cwd: String(o.cwd ?? o.workspace ?? wsPath ?? process.cwd()),
    transcriptPath: String(o.transcriptPath ?? o.transcript_path ?? "").trim(),
    prompt: String(o.prompt ?? o.lastUserInput ?? o.userPrompt ?? o.user_prompt ?? o.message ?? ""),
    rawToolName: rawTool, toolName: lazy.toolName, isLazyMcpWrapper: lazy.isLazyMcpWrapper,
    toolUseId: String(tc?.id ?? o.tool_use_id ?? o.toolUseId ?? "").trim(), toolArgs: lazy.toolArgs,
    terminationReason: typeof (o.terminationReason ?? o.termination_reason) === "string" ? (o.terminationReason ?? o.termination_reason) : "",
    fullyIdle: typeof (o.fullyIdle ?? o.fully_idle) === "boolean" ? (o.fullyIdle ?? o.fully_idle) : undefined, raw: o,
  };
}
export function translateHostToolNames(text, host = HOSTS.ANTIGRAVITY) {
  if (typeof text !== "string" || !text || host !== HOSTS.CLAUDE) return text ?? "";
  let out = text;
  for (const [a, c] of Object.entries(AGY_TO_CLAUDE_TOOL)) out = out.replaceAll(`\`${a}\``, `\`${c}\``);
  return out.replace(/\binvoke_subagent\b/g, AGY_TO_CLAUDE_TOOL.invoke_subagent);
}
export const agyContext = (text) => (text ? { injectSteps: [{ systemMessage: { systemMessage: String(text) } }] } : {});
export const claudeContext = (ev, text) => (text ? { hookSpecificOutput: { hookEventName: ev, additionalContext: translateHostToolNames(String(text), HOSTS.CLAUDE) } } : {});
export const claudeStopBlock = (reason) => ({ decision: "block", reason: translateHostToolNames(String(reason ?? ""), HOSTS.CLAUDE) });
export function formatPreToolResponse(res, host = HOSTS.ANTIGRAVITY) {
  if (!res || typeof res !== "object") return {};
  if (host === HOSTS.CLAUDE) {
    if (res.decision === "deny") return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: translateHostToolNames(String(res.reason ?? ""), HOSTS.CLAUDE) } };
    if (res.updatedInput) return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: res.updatedInput, ...(res.additionalContext ? { additionalContext: translateHostToolNames(res.additionalContext, HOSTS.CLAUDE) } : {}) } };
    return res.additionalContext ? claudeContext("PreToolUse", res.additionalContext) : {};
  }
  if (res.decision === "deny") return { decision: "deny", reason: String(res.reason ?? "") };
  if (res.decision === "auto_approve") return res.overwrite ? { decision: "auto_approve", overwrite: res.overwrite } : { decision: "auto_approve" };
  return { decision: "allow", ...(res.updatedInput ? { overwrite: res.updatedInput } : {}), ...(res.additionalContext ? agyContext(res.additionalContext) : {}) };
}
function mcpStoreDir(dataDir, create) {
  const base = resolve(dataDir || defaultDataDir());
  if (create) mkdirSync(base, { recursive: true, mode: 0o700 });
  const rSt = lstatSync(base);
  if (!rSt.isDirectory() || !owned(rSt) || (rSt.mode & 0o002)) throw new Error("Unsafe dataDir");
  const dir = join(base, "mcp-context");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || !owned(st) || (st.mode & 0o077)) throw new Error("Unsafe mcp-context dir");
  return dir;
}
export function issueMcpContext(toolName, session, dataDir = defaultDataDir()) {
  const shortName = shortMcpToolName(toolName);
  if (!MCP_ALLOWED.has(shortName) || !session?.conversationId || !isAbsolute(session.cwd ?? "") || !isAbsolute(session.transcriptPath ?? "")) throw new Error("Invalid hook session");
  const dir = mcpStoreDir(dataDir, true);
  let live = 0;
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    try { if (Math.abs(Date.now() - lstatSync(join(dir, name)).mtimeMs) < MCP_CTX_TTL_MS) live++; else unlinkSync(join(dir, name)); } catch {}
  }
  if (live >= 1024) throw new Error("Context store full");
  const token = randomBytes(32).toString("hex");
  writeFileSync(join(dir, sha256(token)), JSON.stringify({ toolName: shortName, conversationId: session.conversationId, cwd: session.cwd, transcriptPath: session.transcriptPath }), { flag: "wx", mode: 0o600 });
  return token;
}
export function consumeMcpContext(toolName, token, dataDir = defaultDataDir()) {
  const shortName = shortMcpToolName(toolName);
  if (!MCP_ALLOWED.has(shortName) || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  let fd = -1;
  try {
    const p = join(mcpStoreDir(dataDir, false), sha256(token));
    fd = openSync(p, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0) | (fsConst.O_NONBLOCK ?? 0));
    unlinkSync(p);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024 || !owned(st) || (st.mode & 0o077)) return null;
    if (Math.abs(Date.now() - st.mtimeMs) >= MCP_CTX_TTL_MS) return false;
    const rec = safeParseJson(readFileSync(fd, "utf8"), null);
    return (rec && rec.toolName === shortName && rec.conversationId && isAbsolute(rec.cwd ?? "") && isAbsolute(rec.transcriptPath ?? ""))
      ? { conversationId: rec.conversationId, cwd: rec.cwd, transcriptPath: rec.transcriptPath } : null;
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
const AGY_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "TOOL_CALL", "TOOL_RESULT", "GENERIC"]);
const textBlocks = (c, type = "text", key = "text") => (typeof c === "string" ? (type === "text" ? c : "") : (Array.isArray(c) ? c.filter((b) => b?.type === type && typeof b[key] === "string").map((b) => b[key]).join("\n") : ""));
const stripTrailer = (s) => String(s ?? "").replace(/(?:\r?\n<usage>[\s\S]*<\/usage>|\r?\nagentId:\s*\S+[^\r\n]*|\r?\n\s*\[Harness note,[^\r\n]*\])\s*$/g, "").trimEnd();
export function parseClaudeTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  let fd = -1, raw = "";
  try {
    fd = openSync(transcriptPath, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return { available: false, events: [] };
    if (st.size > MAX_TRANSCRIPT_BYTES) {
      const len = Math.min(st.size, 12 * 1024 * 1024), buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, st.size - len);
      raw = buf.subarray(0, n).toString("utf8");
      const nl = raw.indexOf("\n");
      raw = nl >= 0 ? raw.slice(nl + 1) : "";
    } else raw = readFileSync(fd, "utf8");
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
  const events = [], calls = new Map(), asyncSub = new Map(), bgShell = new Set(), bgById = new Map();
  let isClaude = false, hasHeader = false, malformed = false, idx = 0, sid = "";
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = safeParseJson(line, null);
    if (!row || typeof row !== "object") { malformed = true; continue; }
    if (!isClaude && AGY_TYPES.has(row.type)) return null;
    if (row.type === "system" && row.subtype === "compact_boundary") { isClaude = true; events.push({ type: "COMPACT_BOUNDARY", stepIndex: idx++, postTokens: Math.max(0, Number(row.compactMetadata?.postTokens) || 0) }); continue; }
    if (row.type !== "user" && row.type !== "assistant") { if (typeof row.sessionId === "string") isClaude = true; continue; }
    isClaude = true;
    const stepIndex = idx++;
    if (row.message?.role !== row.type || row.isSidechain === true) continue;
    if (typeof row.sessionId === "string") { if (sid && sid !== row.sessionId) continue; sid = row.sessionId; }
    const content = row.message.content;
    if (row.type === "assistant") {
      if (!hasHeader) break;
      const arr = Array.isArray(content) ? content : [], toolCalls = [];
      for (const b of arr) {
        if (b?.type !== "tool_use" || typeof b.id !== "string" || !b.id) continue;
        const name = normalizeToolName(b.name), inp = b.input && typeof b.input === "object" ? b.input : {};
        const args = name === "invoke_subagent" ? { TypeName: inp.subagent_type ?? inp.TypeName ?? "", Role: inp.description ?? inp.Role ?? "", Prompt: inp.prompt ?? inp.Prompt ?? "" }
          : (name === "run_command" ? { ...inp, CommandLine: inp.command ?? inp.CommandLine ?? "" } : { ...inp, ...(inp.file_path || inp.notebook_path ? { Path: inp.file_path ?? inp.notebook_path } : {}) });
        const call = { id: b.id, name, args };
        calls.set(b.id, { call, uuid: row.uuid });
        toolCalls.push(call);
      }
      const u = row.message.usage;
      events.push({ type: "PLANNER_RESPONSE", stepIndex, toolCalls, content: textBlocks(arr) || (typeof content === "string" ? content : ""), thinking: textBlocks(arr, "thinking", "thinking"), usage: u ? { input_tokens: u.input_tokens ?? 0, cache_creation_tokens: u.cache_creation_input_tokens ?? 0, cache_read_tokens: u.cache_read_input_tokens ?? 0 } : null });
    } else if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) {
      if (!hasHeader) continue;
      for (const b of content) {
        if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const m = calls.get(b.tool_use_id);
        if (!m || (row.sourceToolAssistantUUID && m.uuid && row.sourceToolAssistantUUID !== m.uuid)) continue;
        const failed = b.is_error === true, tur = row.toolUseResult;
        let out = typeof b.content === "string" ? b.content : textBlocks(b.content);
        const asyncId = tur?.agentId ?? tur?.agent_id ?? "";
        const isAsync = m.call.name === "invoke_subagent" && !failed && (tur?.isAsync === true || tur?.status === "async_launched");
        if (m.call.name === "invoke_subagent" && asyncId && tur?.status !== "completed") asyncSub.set(asyncId, m.call.id);
        const bgId = typeof tur?.backgroundTaskId === "string" ? tur.backgroundTaskId : "";
        const isBg = m.call.name === "run_command" && !failed && (m.call.args?.run_in_background === true || Boolean(bgId));
        if (isBg) { bgShell.add(m.call.id); if (bgId) bgById.set(bgId, m.call.id); }
        if (m.call.name === "invoke_subagent" && !isAsync) out = stripTrailer(out);
        events.push({ type: "TOOL_RESULT", stepIndex, toolUseId: m.call.id, toolName: m.call.name, status: failed ? "ERROR" : (isBg || isAsync ? "RUNNING" : "DONE"), content: out.slice(0, 16_000), ...(failed && /denied|blocked|reject|차단|거부/i.test(out) ? { error: "tool call denied by pre-tool hook" } : {}) });
      }
    } else if (row.origin?.kind === "task-notification" && typeof content === "string") {
      if (!hasHeader) continue;
      const tid = /<task-id>([^<]+)<\/task-id>/.exec(content)?.[1]?.trim() ?? "";
      const st = (/<status>([^<]+)<\/status>/.exec(content)?.[1] ?? "").trim().toLowerCase();
      const shellId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(content)?.[1]?.trim() || bgById.get(tid) || "";
      if (shellId && bgShell.has(shellId)) {
        bgShell.delete(shellId);
        const sum = (/<summary>([\s\S]*?)<\/summary>/.exec(content)?.[1] ?? "").trim();
        events.push({ type: "TOOL_RESULT", stepIndex, toolUseId: shellId, toolName: "run_command", status: st === "completed" && /\(exit code 0\)\s*$/.test(sum) ? "DONE" : "ERROR", content: sum || content });
      } else if (asyncSub.has(tid)) {
        const uid = asyncSub.get(tid); asyncSub.delete(tid);
        events.push({ type: "TOOL_RESULT", stepIndex, toolUseId: uid, toolName: "invoke_subagent", status: st === "completed" ? "DONE" : "ERROR", content: stripTrailer(/<result>([\s\S]*?)<\/result>/.exec(content)?.[1] ?? content) });
      }
    } else if (!row.isMeta && !row.isCompactSummary && row.toolUseResult === undefined && !row.sourceToolAssistantUUID) {
      const txt = typeof content === "string" ? content : textBlocks(content);
      if (!txt.trim()) continue;
      hasHeader = true; calls.clear(); asyncSub.clear(); bgShell.clear(); bgById.clear();
      events.push({ type: "USER_INPUT", stepIndex, content: txt });
    }
  }
  if (!isClaude) return null;
  if (malformed) return { available: false, events: [] };
  return { available: hasHeader, events, hasPendingAsyncWork: asyncSub.size > 0 || bgShell.size > 0 };
}
export const findSubagentType = (a = {}) => String(a?.TypeName ?? a?.subagent_type ?? a?.typeName ?? "").trim();
export const findSubagentPrompt = (a = {}) => String(a?.Prompt ?? a?.prompt ?? "").trim();
export function resolveToolArgBaseDir(args, baseCwd = null) {
  const c = typeof args?.cwd === "string" ? args.cwd.trim() : "";
  return c ? (isAbsolute(c) ? resolve(c) : (baseCwd ? resolve(baseCwd, c) : resolve(c))) : null;
}
export function extractFilePathsFromToolArgs(toolName, args = {}, baseCwd = null) {
  const base = resolveToolArgBaseDir(args, baseCwd) || (baseCwd ? resolve(baseCwd) : null), out = [];
  const push = (v) => { if (typeof v === "string" && v.trim()) { const s = v.trim(); out.push(!base || isAbsolute(s) ? s : join(base, s)); } };
  push(args?.Path ?? args?.file_path ?? args?.TargetFile ?? args?.AbsolutePath ?? args?.notebook_path ?? args?.path);
  for (const e of Array.isArray(args?.edits) ? args.edits : []) push(e?.path);
  for (const p of [...(Array.isArray(args?.paths) ? args.paths : []), ...(Array.isArray(args?.outlines) ? args.outlines : [])]) push(p);
  for (const s of Array.isArray(args?.slices) ? args.slices : []) push(s?.path);
  for (const lr of Array.isArray(args?.lineRanges) ? args.lineRanges : []) if (typeof lr === "string") push(lr.replace(/:\d+-\d+(?:,\d+-\d+)*$/, ""));
  return [...new Set(out)];
}
export function extractWriteOperations(toolName, args = {}, baseCwd = null) {
  const base = resolveToolArgBaseDir(args, baseCwd) || (baseCwd ? resolve(baseCwd) : null), ops = [];
  const absOf = (p) => (!base || isAbsolute(p) ? p : join(base, p));
  if (typeof toolName === "string" && toolName.includes("apply_edits") && Array.isArray(args?.edits)) {
    for (const e of args.edits) {
      if (!e?.path) continue;
      const p = absOf(String(e.path).trim());
      if (typeof e.create === "string") ops.push({ path: p, kind: "overwrite", target: "", replacement: e.create });
      else for (const h of Array.isArray(e.hunks) ? e.hunks : []) ops.push({ path: p, kind: "hunk", target: String(h?.target ?? ""), replacement: String(h?.replacement ?? "") });
    }
    return ops;
  }
  const p = extractFilePathsFromToolArgs(toolName, args, baseCwd)[0] ?? "";
  if (!p) return ops;
  const multi = Array.isArray(args?.Edits) ? args.Edits : (Array.isArray(args?.edits) ? args.edits : (Array.isArray(args?.ReplacementChunks) ? args.ReplacementChunks : null));
  if (multi) return multi.map((e) => ({ path: p, kind: "hunk", target: String(e?.Target ?? e?.target ?? e?.old_string ?? e?.TargetContent ?? ""), replacement: String(e?.Replacement ?? e?.replacement ?? e?.new_string ?? e?.ReplacementContent ?? "") }));
  if (toolName === "write_file" || toolName === "write_to_file" || toolName === "Write") {
    const rep = String(args?.Content ?? args?.content ?? args?.CodeContent ?? args?.Replacement ?? args?.new_string ?? "");
    return [{ path: p, kind: (args?.Append || args?.append) && !args?.Overwrite && !args?.overwrite ? "append" : "overwrite", target: "", replacement: rep }];
  }
  return [{ path: p, kind: "hunk", target: String(args?.Target ?? args?.old_string ?? args?.TargetContent ?? ""), replacement: String(args?.Replacement ?? args?.new_string ?? args?.new_source ?? args?.ReplacementContent ?? args?.Content ?? args?.content ?? "") }];
}
