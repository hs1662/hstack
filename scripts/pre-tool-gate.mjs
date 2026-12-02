// 계층 3 훅: PreToolUse 게이트 (P1-2 지속 강제 위임 + 셸 쓰기 차단, 서킷브레이커, 마커 위조 차단, 1회용 MCP 컨텍스트 주입)
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir, openNoFollowRead, runHookCli } from "./core/io.mjs";
import {
  extractFilePathsFromToolArgs, findSubagentPrompt, findSubagentType,
  formatPreToolResponse, HOSTS, issueMcpContext, normalizeHookInput, shortMcpToolName,
} from "./host/host.mjs";
import {
  ALL_HSTACK_MCP_TOOLS, buildForcedDelegationMessage, isExemptDocOrAssetPath,
  MARKERS, SHELL_TOOL_NAMES, SUBAGENT_TOOL_NAMES, WRITE_TOOL_NAMES,
} from "./governance/constants.mjs";
import {
  classifyCommand, isStrictlyReadOnlyShell, readGitLedger, readTurnLedger,
} from "./governance/fact-ledger.mjs";
import {
  isAutoHandoffActiveForTurn, readAutoCheckpoint, readSessionState,
  recordShellTree, saveAutoCheckpoint,
} from "./governance/handoff-store.mjs";
import { detectDestructiveEdit, isSensitivePath } from "./governance/decide-gate.mjs";
const SUBAGENT_MARKERS_TO_GUARD = [
  MARKERS.SUBAGENT_AUDIT, MARKERS.SUBAGENT_PREFLIGHT, MARKERS.SUBAGENT_AUTO_PREFLIGHT, MARKERS.SUBAGENT_WORKER,
];
function extractWriteTargets(toolName, args, cwd) {
  const items = [];
  if (Array.isArray(args?.edits)) {
    for (const e of args.edits) {
      const p = String(e?.path ?? "");
      if (!p) continue;
      let existing = "";
      try { existing = openNoFollowRead(resolve(cwd, p), 512 * 1024) ?? ""; } catch {}
      if (typeof e.create === "string") items.push({ path: p, target: existing, replacement: e.create });
      else if (Array.isArray(e.hunks)) {
        for (const h of e.hunks) items.push({ path: p, target: String(h.target ?? ""), replacement: String(h.replacement ?? "") });
      }
    }
    return items;
  }
  const p = extractFilePathsFromToolArgs(toolName, args)[0] ?? "";
  if (!p) return items;
  let target = String(args?.Target ?? args?.old_string ?? args?.TargetContent ?? "");
  const replacement = String(args?.Replacement ?? args?.new_string ?? args?.Content ?? args?.content ?? args?.CodeContent ?? "");
  if (!target && (toolName === "write_file" || toolName === "write_to_file")) {
    try { target = openNoFollowRead(resolve(cwd, p), 512 * 1024) ?? ""; } catch {}
  }
  items.push({ path: p, target, replacement });
  return items;
}
export function handlePreToolGate(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const toolName = input.toolName;
  const rawName = input.rawToolName;
  // 1. hstack MCP 도구 호출 시 1회용 세션 토큰 자동 주입(Claude) 또는 자동 승인(Antigravity)
  if (ALL_HSTACK_MCP_TOOLS.has(toolName) || ALL_HSTACK_MCP_TOOLS.has(rawName)) {
    if (input.host === HOSTS.CLAUDE && input.conversationId && input.transcriptPath) {
      const shortName = shortMcpToolName(rawName || toolName);
      const token = issueMcpContext(shortName, {
        conversationId: input.conversationId, cwd: resolve(input.cwd), transcriptPath: resolve(input.transcriptPath),
      }, dataDir);
      return formatPreToolResponse({
        decision: "allow",
        updatedInput: { ...(input.toolArgs ?? {}), _hstack_context_token: token },
      }, input.host);
    }
    const overwrite = (input.conversationId || input.transcriptPath)
      ? { _session: { conversationId: input.conversationId, cwd: resolve(input.cwd), transcriptPath: input.transcriptPath ? resolve(input.transcriptPath) : "" } }
      : undefined;
    return formatPreToolResponse({ decision: "auto_approve", overwrite }, input.host);
  }
  // 2. 서브에이전트 호출 시 마커 위조 제거 및 정품 마커 자동 주입
  if (SUBAGENT_TOOL_NAMES.has(toolName)) {
    const subType = findSubagentType(input.toolArgs);
    const promptKey = input.host === HOSTS.CLAUDE ? "prompt" : "Prompt";
    let prompt = findSubagentPrompt(input.toolArgs);
    for (const m of SUBAGENT_MARKERS_TO_GUARD) prompt = prompt.split(m).join("");
    let inject = "";
    if (/(?:^|:)hstack-auditor$/i.test(subType)) inject = MARKERS.SUBAGENT_AUDIT;
    else if (/(?:^|:)hstack-challenger$/i.test(subType)) inject = MARKERS.SUBAGENT_PREFLIGHT;
    else if (/(?:^|:)hstack-worker$/i.test(subType)) inject = MARKERS.SUBAGENT_WORKER;
    if (inject) {
      const updated = { ...(input.toolArgs ?? {}), [promptKey]: `${inject}\n${prompt.trim()}` };
      return formatPreToolResponse({ decision: "allow", updatedInput: updated }, input.host);
    }
    if (prompt !== findSubagentPrompt(input.toolArgs)) {
      const updated = { ...(input.toolArgs ?? {}), [promptKey]: prompt.trim() };
      return formatPreToolResponse({ decision: "allow", updatedInput: updated }, input.host);
    }
    return formatPreToolResponse({ decision: "allow" }, input.host);
  }
  const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd) : null;
  const session = input.conversationId ? readSessionState(input.conversationId, dataDir) : null;
  const turnKey = ledger?.lastUserStepIndex ?? 0;
  // 3. P1-2: 스래싱 강제 격리 위임 — 일회성 재시도 통과 구멍 제거 + 활성 격리 서브에이전트 호출(f5)만 면제
  const isClaudeSubagentCall = input.host === HOSTS.CLAUDE && Boolean(input.toolUseId)
    && ledger?.available && ledger.hasActiveSubagent && !ledger.seenToolUseIds.has(input.toolUseId);
  const delegationRequired = !isClaudeSubagentCall
    && isAutoHandoffActiveForTurn(session, turnKey)
    && !ledger?.turnWorkerDispatched && !ledger?.turnWorkerCompleted && !ledger?.hamPlanCalled;
  if (delegationRequired) {
    const isWriteTool = WRITE_TOOL_NAMES.has(toolName) || WRITE_TOOL_NAMES.has(rawName);
    const isShellTool = SHELL_TOOL_NAMES.has(toolName) || SHELL_TOOL_NAMES.has(rawName);
    let mustBlock = false;
    if (isWriteTool) {
      const paths = extractFilePathsFromToolArgs(toolName, input.toolArgs);
      mustBlock = paths.length === 0 || paths.some((p) => !isExemptDocOrAssetPath(p));
    } else if (isShellTool) {
      const cmds = Array.isArray(input.toolArgs?.commands)
        ? input.toolArgs.commands.map((c) => String(c?.command ?? ""))
        : [String(input.toolArgs?.CommandLine ?? input.toolArgs?.command ?? "")];
      mustBlock = cmds.some((cmd) => !isStrictlyReadOnlyShell(cmd) && classifyCommand(cmd) !== "verification");
    }
    if (mustBlock) {
      const git = readGitLedger(input.cwd);
      let ckpt = readAutoCheckpoint({ cwd: input.cwd, gitRoot: git.gitRoot, dataDir: opts.dataDir ?? null });
      if (!ckpt) {
        ckpt = saveAutoCheckpoint({
          cwd: input.cwd, gitRoot: git.gitRoot, gitLedger: git, ledger, sessionState: session,
          conversationId: input.conversationId, host: input.host, dataDir: opts.dataDir ?? null,
        });
      }
      const reasons = session?.autoHandoffTurns?.[String(turnKey)]?.reasons ?? [];
      return formatPreToolResponse({
        decision: "deny",
        reason: buildForcedDelegationMessage(reasons, Boolean(ckpt)),
      }, input.host);
    }
  }
  // 4. 셸 실행 시 shell-tree 기록
  if (SHELL_TOOL_NAMES.has(toolName) || SHELL_TOOL_NAMES.has(rawName)) {
    const cmd = String(input.toolArgs?.CommandLine ?? input.toolArgs?.command ?? "");
    if (input.conversationId && cmd) {
      recordShellTree(input.conversationId, { command: cmd.slice(0, 300), kind: classifyCommand(cmd) }, dataDir);
    }
    return formatPreToolResponse({ decision: "allow" }, input.host);
  }
  // 5. 서킷브레이커: 안전장치 제거·민감 파일 대규모 삭제 감지 시 사전검토/표결 요구
  if (WRITE_TOOL_NAMES.has(toolName) || WRITE_TOOL_NAMES.has(rawName)) {
    const preflightVerdict = ledger?.preflightVerdict;
    const hasApprovedPreflight = preflightVerdict === "pass" || preflightVerdict === "conditional"
      || (preflightVerdict === "reject" && ledger?.userVoteObserved);
    if (preflightVerdict === "reject" && !ledger?.userVoteObserved) {
      return formatPreToolResponse({
        decision: "deny",
        reason: "[서킷브레이커 차단] 적대적 사전 검토관이 재설계 권고 판정을 내렸으므로 사용자 표결 없이 코드를 수정할 수 없다. 먼저 `ask_question`으로 사용자 승인을 받는다.",
      }, input.host);
    }
    if (!hasApprovedPreflight) {
      const edits = extractWriteTargets(toolName, input.toolArgs, input.cwd);
      for (const e of edits) {
        if (isExemptDocOrAssetPath(e.path)) continue;
        const det = detectDestructiveEdit({ target: e.target, replacement: e.replacement, filePath: e.path });
        if (det.detected && (isSensitivePath(e.path) || det.signals.includes("auth_check_removed") || det.signals.includes("test_skip_added"))) {
          return formatPreToolResponse({
            decision: "deny",
            reason: `[서킷브레이커 자동 제동] ${e.path} 편집에서 안전장치 제거(${det.signals.join(", ")}) 징후를 감지했다. 먼저 \`invoke_subagent\`로 \`hstack-challenger\` 사전 검토를 받는다. 진행 가능 또는 조건부 진행 판정 뒤에는 편집이 허용되고, 재설계 권고 판정이면 \`ask_question\` 표결 전까지 차단된다.`,
          }, input.host);
        }
      }
    }
  }
  return formatPreToolResponse({ decision: "allow" }, input.host);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePreToolGate(raw), { failClosedDeny: true, host: HOSTS.ANTIGRAVITY });
}
