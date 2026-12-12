// 계층 3 훅: Stop (작업 트리 변경·영수증 기반 미검증 수정 차단 + 인간 문체 이중 모드 점검)
import { fileURLToPath } from "node:url";
import { defaultDataDir, resolveGitRootFast, runHookCli } from "./core/io.mjs";
import {
  analyzeDiscourseStructure, analyzeHumanProse, formatDiscourseFeedback,
  formatProseFeedback, resolveEffectiveProseMode,
} from "./core/guard.mjs";
import { claudeStopBlock, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { DEFAULT_CONFIG, isExemptDocOrAssetPath } from "./governance/constants.mjs";
import { loadProjectConfig, readGitLedger, readTurnLedger } from "./governance/fact-ledger.mjs";
import { resetSessionFieldIfPresent, updateSessionState } from "./governance/handoff-store.mjs";
import {
  clearTurnBaseline, computeRuntimeCodeHash, computeWorktreeFingerprint, diffHeadChangedFiles, diffTreesChangedFiles,
  filterGitIgnoredFiles, findUnverifiedIgnoredWrites, hasConcurrentRepoBaseline, hasTreeReceipt, hasWorkerTreeReceipt,
  incrementTurnBaselineBlocks, readTurnBaseline, resolveGitPathsAndHead,
} from "./governance/tree-receipt.mjs";

export function handleStop(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const key = input.baselineKey;
  const isWorker = input.host === HOSTS.ANTIGRAVITY && Boolean(input.rootConversationId && input.conversationId && input.conversationId !== input.rootConversationId);
  const hasRunningBg = input.backgroundTasks.some((t) => t?.status === "running");
  const ledgerCached = (input.fullyIdle === undefined && !hasRunningBg && input.transcriptPath)
    ? readTurnLedger(input.transcriptPath, input.cwd, { dataDir }) : null;
  const isBusy = input.fullyIdle === false || hasRunningBg || Boolean(ledgerCached?.hasPendingAsyncWork);
  const allow = (extra = {}) => {
    if (key && !isBusy && !isWorker) clearTurnBaseline(key, dataDir);
    if (isWorker && input.conversationId) { try { resetSessionFieldIfPresent(input.conversationId, "workerStopBlocks", 0, dataDir); } catch {} }
    return extra;
  };
  const block = (reason) => (input.host === HOSTS.CLAUDE ? claudeStopBlock(reason) : { decision: "block", reason });
  const getLedger = () => ledgerCached ?? (input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd, { dataDir }) : null);
  const checkProseAtStop = () => {
    if (isWorker || isBusy) return allow();
    const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
    if (cfg.language !== "ko") return allow();
    const l = getLedger();
    const reply = typeof input.raw?.last_assistant_message === "string" && input.raw.last_assistant_message.trim()
      ? input.raw.last_assistant_message
      : (typeof input.raw?.response === "string" && input.raw.response.trim() ? input.raw.response : (l?.lastPlannerReply ?? ""));
    if (!reply) return allow();
    const prompt = l?.lastUserPrompt || input.prompt || "";
    const mode = resolveEffectiveProseMode(cfg, prompt, opts.env ?? process.env);
    if (mode === "off") return allow();
    const prose = analyzeHumanProse(reply, { prompt });
    const structure = analyzeDiscourseStructure(reply, { prompt });
    const hasProseIssue = prose.status === "slop_detected";
    const hasStructIssue = structure.status === "structure_needs_polish";
    if (!hasProseIssue && !hasStructIssue) return allow();
    const buildMsg = (blocking) => [
      ...(hasProseIssue ? [formatProseFeedback(prose, { blocking })] : []),
      ...(hasStructIssue ? [formatDiscourseFeedback(structure, { blocking })] : []),
    ].join("\n");
    if (mode === "strict" && key && (prose.severity === "S1" || (prose.score + structure.score) >= 4)) {
      const turnKey = `${l?.turnIndex ?? 0}:${l?.lastUserStepIndex ?? 0}`;
      let alreadyBlocked = false;
      try {
        updateSessionState(key, (prev) => {
          alreadyBlocked = prev.proseBlockedTurnKey === turnKey;
          return alreadyBlocked ? prev : { ...prev, proseBlockedTurnKey: turnKey };
        }, dataDir);
      } catch { alreadyBlocked = true; }
      if (!alreadyBlocked) return block(buildMsg(true));
    }
    return input.host === HOSTS.CLAUDE ? allow({ systemMessage: buildMsg(false) }) : allow();
  };
  const hasDirtyGit = (dirs) => dirs.some((d) => d && readGitLedger(d).allDirtyFiles.some((f) => !f.endsWith("/") && !isExemptDocOrAssetPath(f)));
  const fallbackLedger = (dirs = []) => {
    const l = getLedger();
    if (l?.available && (l.hasNonExemptWrite || l.lastWriteStepIndex >= 0) && !(l.lastGatePassed && l.lastGateStepIndex >= l.lastWriteStepIndex)) {
      return block("[완료 검증 누락] 이번 턴에서 수정한 코드가 있으나 완료 검증 게이트(`mcp_hstack_gate_verify_completion`) 통과 기록이 없습니다. 검증 명령을 실행하고 완료 검증 도구를 통과한 뒤 응답을 마무리하세요.");
    }
    if (dirs.length && hasDirtyGit(dirs)) {
      return block("[완료 검증 누락] 작업 트리 지문을 계산할 수 없는 상태에서 미검증 변경이 감지되었습니다. 검증 명령과 완료 검증 도구(`mcp_hstack_gate_verify_completion`)를 통과한 뒤 응답을 마무리하세요.");
    }
    return allow();
  };
  if (input.host === HOSTS.ANTIGRAVITY && input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return allow();
  if (isBusy) return allow();
  if (!key) return fallbackLedger();
  // 읽기 전용 서브에이전트는 파일/셸 쓰기가 0건이면(readonly 셸만 실행했어도) 루트 기준선을 보존하고 즉시 허용
  if (isWorker && input.transcriptPath) {
    const wl = getLedger();
    if (wl?.available && !wl.hasNonExemptWrite && wl.lastWriteStepIndex < 0) return allow();
  }
  const turnLedger = input.transcriptPath ? getLedger() : null;
  if (!isWorker && turnLedger?.available) {
    // 본 대화창이 마지막 쓰기 이후 이미 완료 검증 게이트를 통과했다면 타 세션의 후속 편집으로 중복 재차단하지 않음
    if (turnLedger.lastGatePassed && turnLedger.lastGateStepIndex >= turnLedger.lastWriteStepIndex) return checkProseAtStop();
    // 본 대화창이 읽기·조회 도구만 실행하고 쓰기는 0건이면 타 세션의 cwd 변경에 오염되지 않고 즉시 통과
    if (!turnLedger.hasNonExemptWrite && turnLedger.lastWriteStepIndex < 0 && turnLedger.hasToolActivity) return checkProseAtStop();
  }
  const baseline = readTurnBaseline(key, dataDir, input.cwd);
  if (!baseline.exists) return checkProseAtStop();
  const repoEntries = Object.entries(baseline.trees ?? {}).filter(([t, b]) => Boolean(t && b));
  const failedTops = new Set((baseline.failedTrees ?? []).filter((t) => typeof t === "string" && t));
  let nonGitReason = null;
  if (!repoEntries.length) {
    const bt = baseline.matchedTree ?? baseline.tree;
    if (baseline.isGitRepo && !bt) failedTops.add(baseline.cwdTop || baseline.top || input.cwd);
    else if (!baseline.isGitRepo && !failedTops.size) {
      const fb = fallbackLedger();
      if (fb?.decision === "block") nonGitReason = fb.reason; else return fb;
    } else if (bt) repoEntries.push([input.cwd, bt]);
  }
  if (!isWorker && turnLedger?.available && !turnLedger.hasNonExemptWrite && turnLedger.lastWriteStepIndex < 0
    && repoEntries.length > 0 && repoEntries.every(([repoTop]) => hasConcurrentRepoBaseline(key, repoTop, dataDir))) {
    return checkProseAtStop();
  }
  let unverified = nonGitReason ? "NON_GIT_UNVERIFIED" : null;
  let fpUnavail = failedTops.size > 0;
  const cwdGitTop = resolveGitRootFast(input.cwd);
  const repoLedgerCache = new Map();
  const ledgerForRepo = (repoTop) => {
    if (!turnLedger?.available || !input.transcriptPath) return null;
    if (cwdGitTop && repoTop === cwdGitTop) return turnLedger;
    if (!repoLedgerCache.has(repoTop)) repoLedgerCache.set(repoTop, readTurnLedger(input.transcriptPath, repoTop, { dataDir }));
    return repoLedgerCache.get(repoTop);
  };
  const accepted = (oid) => hasTreeReceipt(oid, dataDir) || (isWorker && hasWorkerTreeReceipt(key, oid, dataDir));
  let inspectedOwnedRepo = false;
  for (const [repoTop, baseTree] of repoEntries) {
    const rl = ledgerForRepo(repoTop);
    if (!isWorker && rl?.available && !rl.hasInRepoNonExemptWrite && rl.lastInRepoWriteStepIndex < 0
      && (turnLedger.hasNonExemptWrite || turnLedger.lastWriteStepIndex >= 0 || rl.hasToolActivity || hasConcurrentRepoBaseline(key, repoTop, dataDir))) {
      continue;
    }
    inspectedOwnedRepo = true;
    const meta = resolveGitPathsAndHead(repoTop);
    const repoTree = computeWorktreeFingerprint(repoTop, dataDir, meta ? { scopeKey: key, gitPaths: meta } : { scopeKey: key });
    if (!repoTree) { fpUnavail = true; failedTops.add(repoTop); continue; }
    if (accepted(repoTree)) continue;
    if (repoTree === baseTree) {
      const bh = baseline.heads?.[repoTop] ?? (repoTop === baseline.top ? baseline.head : null);
      if (bh && diffHeadChangedFiles(repoTop, bh, meta?.head).some((f) => !isExemptDocOrAssetPath(f))) { unverified = repoTree; break; }
      continue;
    }
    const ch = diffTreesChangedFiles(repoTop, baseTree, repoTree, dataDir, { scopeKey: key });
    if (Array.isArray(ch) && ch.length && ch.every((f) => isExemptDocOrAssetPath(f))) continue;
    unverified = repoTree;
    break;
  }
  if (!unverified && !isWorker && turnLedger?.available && !inspectedOwnedRepo && (turnLedger.hasNonExemptWrite || turnLedger.lastWriteStepIndex >= 0)
    && !(turnLedger.lastGatePassed && turnLedger.lastGateStepIndex >= turnLedger.lastWriteStepIndex)) {
    const fb = fallbackLedger();
    if (fb?.decision === "block") { nonGitReason = fb.reason; unverified = "EXTERNAL_WRITE_UNVERIFIED"; }
  }
  if (!unverified) {
    if (findUnverifiedIgnoredWrites(baseline, { allowWorkerVerified: isWorker }).unverified.length > 0) unverified = "IGNORED_WRITE_UNVERIFIED";
    else if (!Object.keys(baseline.ignoredSnapshots ?? {}).length) {
      const l = getLedger(), top = baseline.cwdTop || baseline.top || input.cwd;
      if (l?.available && l.hasNonExemptWrite && top && !(l.lastGatePassed && l.lastGateStepIndex >= l.lastWriteStepIndex)
        && filterGitIgnoredFiles(top, [...(l.turnCodeWrittenFiles ?? [])]).size > 0) unverified = "IGNORED_WRITE_UNVERIFIED";
    }
  }
  if (!unverified && fpUnavail) {
    const l = getLedger();
    if (Boolean(l?.available && (l.hasNonExemptWrite || l.lastWriteStepIndex >= 0)) || hasDirtyGit([...failedTops])) unverified = "FINGERPRINT_UNAVAILABLE";
  }
  if (!unverified) return checkProseAtStop();
  if (!isWorker) {
    if (baseline.blocks >= 3) {
      clearTurnBaseline(key, dataDir);
      const warn = "[완료 검증 상한 초과] 미검증 작업 트리 변경으로 3회 차단되었으나 해결되지 않아 이번 종료를 허용했습니다. 변경 사항을 직접 확인하고 검증을 실행하세요.";
      return input.host === HOSTS.CLAUDE ? { systemMessage: warn } : {};
    }
    incrementTurnBaselineBlocks(key, dataDir);
  } else if (input.conversationId) {
    let curBlocks = 0;
    try {
      updateSessionState(input.conversationId, (prev) => {
        curBlocks = Number(prev.workerStopBlocks ?? 0);
        return { ...prev, workerStopBlocks: curBlocks >= 3 ? 0 : curBlocks + 1 };
      }, dataDir);
    } catch {}
    if (curBlocks >= 3) return {};
  }
  if (nonGitReason) return block(nonGitReason);
  const gf = baseline.lastGateFailure;
  if (gf && typeof gf === "object") {
    const dh = computeRuntimeCodeHash(), sh = String(gf.serverRuntimeHash ?? "");
    const drifted = Boolean(gf.codeDrifted || (sh && dh && sh !== dh));
    const tag = Array.isArray(gf.rules) && gf.rules.length ? gf.rules.join(", ") : "UNKNOWN";
    const sum = String(gf.summary ?? "").trim() || "직전 완료 검증이 반려되었습니다.";
    return block(`[완료 검증 미해결] 직전 완료 검증 게이트(\`mcp_hstack_gate_verify_completion\`)가 반려되었습니다(${tag}): ${sum} 지적된 항목을 해결한 뒤 완료 검증을 다시 통과하세요.${drifted ? ` [자가 진단] 상주 MCP 서버 코드 불일치(server=${sh}, disk=${dh}).` : ""}`);
  }
  return block("[완료 검증 누락] 작업 트리에 미검증 변경이 있으나 완료 검증 게이트(`mcp_hstack_gate_verify_completion`) 통과 영수증이 없습니다. 검증 명령은 파이프·`;`·`||` 없이 단독 또는 `&&`로만 실행한 뒤 완료 검증을 통과하세요.");
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runHookCli((raw) => handleStop(raw));
