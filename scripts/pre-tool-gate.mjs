// 계층 3 훅: PreToolUse 게이트 (1회용 MCP 컨텍스트 주입, 서킷브레이커)
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir, openNoFollowRead, runHookCli } from "./core/io.mjs";
import {
  extractFilePathsFromToolArgs, formatPreToolResponse, HOSTS, issueMcpContext,
  normalizeHookInput, shortMcpToolName,
} from "./host/host.mjs";
import {
  ALL_HSTACK_MCP_TOOLS, isExemptDocOrAssetPath, SHELL_TOOL_NAMES, WRITE_TOOL_NAMES,
} from "./governance/constants.mjs";
import { classifyCommand, readTurnLedger } from "./governance/fact-ledger.mjs";
import { detectDestructiveEdit, isSensitivePath } from "./governance/decide-gate.mjs";
import { computeWorktreeFingerprint, ensureTurnBaseline, recordVerifyTree } from "./governance/tree-receipt.mjs";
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
  // hstack MCP 도구가 아닌 호출 시 턴 기준선 지문을 배타 생성(실패해도 도구 호출 차단 금지)
  if (input.baselineKey) {
    ensureTurnBaseline(input.baselineKey, input.cwd, dataDir);
  }
  // 검증 셸 도구 호출 시 실제 conversationId와 항목 키(Claude toolUseId / Antigravity stepIdx)로 검증 시점 트리 기록
  if ((SHELL_TOOL_NAMES.has(toolName) || SHELL_TOOL_NAMES.has(rawName)) && input.conversationId) {
    const isVerifyCall = toolName === "mcp_agy-fast_fast_run_checks"
      ? (Array.isArray(input.toolArgs?.commands) && input.toolArgs.commands.some((c) => classifyCommand(String(c?.command ?? "")) === "verification"))
      : classifyCommand(String(input.toolArgs?.CommandLine ?? input.toolArgs?.command ?? "")) === "verification";
    const itemKey = input.host === HOSTS.CLAUDE
      ? input.toolUseId
      : (input.stepIdx !== undefined ? String(input.stepIdx) : "");
    if (isVerifyCall && itemKey) {
      try {
        const tree = computeWorktreeFingerprint(input.cwd, dataDir, { ephemeral: true });
        recordVerifyTree(input.conversationId, itemKey, tree, dataDir);
      } catch {}
    }
  }
  // 2. 서킷브레이커: 안전장치 제거·민감 파일 대규모 삭제 감지 시 사전검토/표결 요구 (쓰기 도구일 때만 원장 파싱)
  if (WRITE_TOOL_NAMES.has(toolName) || WRITE_TOOL_NAMES.has(rawName)) {
    const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd) : null;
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
