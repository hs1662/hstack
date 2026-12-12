// 계층 4 서버/CLI: MCP 게이트(verify_completion, manage_handoff) + CLI(verify, relay, gc, handoff, loop2)
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir, hasUnsafePathSymlink, isSymlink, normalizeRelPath, resolveSharedHandoffBaseDir, safeParseJson, writeFileAtomic } from "../core/io.mjs";
import { consumeMcpContext, HOSTS, translateHostToolNames } from "../host/host.mjs";
import { DEFAULT_CONFIG, isExemptDocOrAssetPath } from "../governance/constants.mjs";
import { classifyCommand, detectTestInfrastructure, loadProjectConfig, readGitLedger, readTurnLedger, splitShellSegments, tokenizeShellSegment } from "../governance/fact-ledger.mjs";
import { clearHandoffSnapshots, computeWorkspaceKey, listHandoffSnapshots, loadHandoffSnapshot, saveHandoffSnapshot, setHandoffPin } from "../governance/handoff-store.mjs";
import { applyNativeVerificationToDecision, decideVerificationGate } from "../governance/decide-gate.mjs";
import {
  formatNativeFailureMessage, resolveNativeGateMode, resolveNativeHarnessBinary,
  resolveNativeVerifyTimeoutMs, resolveSafeBaseRefForNative, runNativeVerify,
} from "../governance/native-harness.mjs";
import { resolveFastTargetTests } from "../loop2/scope.mjs";
import { resolveNarrowedNativeCommands } from "../loop2/evaluator.mjs";
import {
  inspectUlwReadiness, loadUlwRunState, planUlwRun, spawnDetachedUlwRun, verifyCitationSpans,
} from "../ulw/engine.mjs";
import {
  deleteGraphTemplate, listGraphTemplates, loadGraphTemplate, saveGraphTemplate,
} from "../ulw/library.mjs";
import {
  computeRuntimeCodeHash, computeWorktreeFingerprint, diffHeadChangedFiles, diffStatLinesForTrees, diffTreesChangedFiles,
  findUnverifiedIgnoredWrites, hasTreeReceipt, markIgnoredWritesVerified, readLatestVerifyTree, readTurnBaseline,
  readVerifyTree, recordTurnGateOutcome, resolveGitPathsAndHead, runStorageGc, writeTreeReceiptForOid, writeWorkerTreeReceiptForOid,
} from "../governance/tree-receipt.mjs";

const SERVER_INFO = { name: "hstack-gate", version: "0.1.0" };
export const BOOT_RUNTIME_HASH = computeRuntimeCodeHash();
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_RELAY_DEPTH = 3;
const SYNTAX_ONLY_RE = /^\s*(?:(?:ba)?sh\s+-n\b|node\s+--check\b|python3?\s+-m\s+(?:py_compile|compileall)\b)/i;
const LEAD_ENV_RE = /^\s*(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)+/i;
const LOOPBACK_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/i;

function isSyntaxOnlyVerifyChain(cmd) {
  const segs = splitShellSegments(String(cmd ?? "")).filter((r) => { const t = r.trim(); return t && !/^cd\s+/i.test(t) && classifyCommand(t) === "verification"; })
    .map((r) => { const w = r.replace(LEAD_ENV_RE, "").trim(); return (tokenizeShellSegment(w).join(" ") || w).replace(LEAD_ENV_RE, "").trim(); });
  return segs.length > 0 && segs.every((s) => SYNTAX_ONLY_RE.test(s));
}
export function planNativeVerifyExecution({ repoRoot = "", changedFiles = [], commands = [], baseRef = "", env = process.env, config = {}, explicitTimeoutMs = null } = {}) {
  const cleanCmds = (Array.isArray(commands) ? commands : [commands]).map((c) => String(c ?? "").trim()).filter(Boolean);
  const normChanged = [...new Set((Array.isArray(changedFiles) ? changedFiles : []).map((f) => String(f ?? "").trim().replace(/\\/g, "/")).filter((f) => f && !isExemptDocOrAssetPath(f)))];
  let effectiveCommands = cleanCmds, narrowed = false, matchedTests = [], fallbackReason = null;
  if (repoRoot && normChanged.length && cleanCmds.length) {
    const t = resolveFastTargetTests(repoRoot, normChanged);
    if (t.complete) {
      const fast = resolveNarrowedNativeCommands(cleanCmds, t.matchedTests, repoRoot);
      const same = Boolean(fast && fast.length === cleanCmds.length && fast.every((c, i) => c.trim() === cleanCmds[i].trim()));
      if (fast?.length && !same) { effectiveCommands = fast; narrowed = true; matchedTests = t.matchedTests; }
      else if (!fast) fallbackReason = "verify_cmd_not_narrowable";
    } else fallbackReason = t.fallbackReason || "unmapped_changed_files";
  }
  const timeoutMs = resolveNativeVerifyTimeoutMs({ commands: effectiveCommands, baseRef, explicitTimeoutMs, env, config });
  return { effectiveCommands, narrowed, matchedTests, fallbackReason, timeoutMs };
}
const SQUAD_INPUT_SCHEMA = { type: "object", required: ["action"], properties: { action: { type: "string", enum: ["plan", "start_detached", "status", "runners", "verify_citations", "library_save", "library_load", "library_list", "library_delete"] }, run_id: { type: "string" }, name: { type: "string" }, scope: { type: "string", enum: ["project", "user"] }, suffix: { type: "string" }, vars: { type: "object" }, spec: { type: "object" }, citations: { type: "array", items: { type: "object" } }, _hstack_context_token: { type: "string" } } };
const TOOLS = [
  { name: "verify_completion", description: "수정한 파일, 읽은 파일, 실행한 검증 명령을 실제 작업 기록과 대조해 완료 보고 정확성을 확인한다.", inputSchema: { type: "object", required: ["modified_files", "inspected_files", "verification_runs", "unverified_scope", "self_assessment"], properties: { modified_files: { type: "array", items: { type: "string" } }, inspected_files: { type: "array", items: { type: "string" } }, verification_runs: { type: "array", items: { type: "object", required: ["command", "outcome"], properties: { command: { type: "string" }, outcome: { type: "string", enum: ["pass", "fail", "expected_fail", "not_applicable"] }, reason_if_na: { type: "string" } } } }, unverified_scope: { type: "array", items: { type: "string" } }, self_assessment: { type: "string" }, _hstack_context_token: { type: "string" } } } },
  { name: "manage_handoff", description: "검증된 팩트와 남은 작업을 기계 증거와 결합해 저장·조회·불러오기·보존·정리한다.", inputSchema: { type: "object", required: ["action"], properties: { action: { type: "string", enum: ["save", "load", "list", "pin", "unpin", "list_pinned", "clear"] }, snapshot_id: { type: "string" }, objective: { type: "string" }, pin_owner: { type: "string" }, verified_facts: { type: "array", items: { type: "string" } }, remaining_tasks: { type: "array", items: { type: "string" } }, failed_approaches: { type: "array", items: { type: "string" } }, open_risks: { type: "array", items: { type: "string" } }, _hstack_context_token: { type: "string" } } } },
  { name: "manage_squad", description: "5대 모델 파레토 최적 배정과 외부 임시 작업방·실물 검문·타사 교차 검수·작업 흐름 보관함을 결합한 정예 합동 분업 스킬(squad) 엔진을 계획·배경 기동·조회·보관한다.", inputSchema: SQUAD_INPUT_SCHEMA },
  { name: "manage_ulw", description: "manage_squad의 하위 호환 별칭 도구. 5대 모델 정예 합동 분업 엔진을 계획·배경 기동·조회·보관한다.", inputSchema: SQUAD_INPUT_SCHEMA },
];
function resolveCallContext(toolName, args, defaults = {}) {
  const dataDir = defaults.dataDir ?? defaultDataDir(), handoffDataDir = defaults.dataDir ?? null;
  const isClaude = !defaults.cliMode && (defaults.host === HOSTS.CLAUDE || process.env.HSTACK_HOST === HOSTS.CLAUDE || Boolean(process.env.CLAUDE_PLUGIN_ROOT));
  if (typeof args?._hstack_context_token === "string" && args._hstack_context_token) {
    const c = consumeMcpContext(toolName, args._hstack_context_token, dataDir);
    if (c === false) return { error: "만료된 MCP 컨텍스트 토큰입니다. 도구를 다시 호출해 새 토큰을 발급받으세요." };
    if (c === null) return { error: "유효하지 않은 MCP 컨텍스트 토큰입니다." };
    return { ...c, baselineKey: c.conversationId, host: HOSTS.CLAUDE, dataDir, handoffDataDir };
  }
  if (isClaude) return { error: "Claude 호스트에서는 PreToolUse 훅이 발급한 1회용 _hstack_context_token이 필수입니다." };
  const s = args?._session && typeof args._session === "object" ? args._session : {};
  const cid = String(s.conversationId ?? defaults.conversationId ?? process.env.HSTACK_CONVERSATION_ID ?? "");
  return {
    conversationId: cid, baselineKey: String(s.baselineKey ?? s.rootConversationId ?? defaults.baselineKey ?? defaults.rootConversationId ?? cid),
    cwd: String((typeof s.cwd === "string" && isAbsolute(s.cwd) && !isSymlink(s.cwd) ? s.cwd : undefined) ?? defaults.cwd ?? process.env.HSTACK_CWD ?? process.cwd()),
    transcriptPath: String((typeof s.transcriptPath === "string" && isAbsolute(s.transcriptPath) && !isSymlink(s.transcriptPath) ? s.transcriptPath : undefined) ?? defaults.transcriptPath ?? process.env.HSTACK_TRANSCRIPT_PATH ?? ""),
    host: defaults.host ?? HOSTS.ANTIGRAVITY, dataDir, handoffDataDir,
  };
}
function collectRepoVerificationDelta({ cwd, dataDir, baseKey, baseline, meta, curTree, isWorker, objOpts }) {
  const curTop = meta?.top ?? null;
  let fpUnavail = Boolean(meta && !curTree) || Boolean(baseline?.exists && curTop && (baseline.failedTrees ?? []).includes(curTop) && !baseline.matchedTree);
  const diffCh = (baseline?.matchedTree && curTree && baseline.matchedTree !== curTree) ? (diffTreesChangedFiles(cwd, baseline.matchedTree, curTree, dataDir, { scopeKey: baseKey }) ?? []) : [];
  const headCh = baseline?.matchedHead ? diffHeadChangedFiles(cwd, baseline.matchedHead, meta?.head) : [];
  const extraUnrec = [], extraRepos = [], seenTops = new Set();
  for (const [rt, bt] of Object.entries(baseline?.trees ?? {})) {
    if (!rt || !bt || (curTop && rt === curTop)) continue;
    seenTops.add(rt);
    const rTree = computeWorktreeFingerprint(rt, dataDir, objOpts);
    if (!rTree) fpUnavail = true;
    const rDiff = (rTree && rTree !== bt) ? (diffTreesChangedFiles(rt, bt, rTree, dataDir, { scopeKey: baseKey }) ?? []) : [];
    const rHead = baseline.heads?.[rt] ? diffHeadChangedFiles(rt, baseline.heads[rt]) : [];
    const rDirty = !rTree ? readGitLedger(rt).allDirtyFiles.filter((f) => !f.endsWith("/") && !isExemptDocOrAssetPath(f)) : [];
    const hasRec = Boolean(rTree && hasTreeReceipt(rTree, dataDir));
    if (!hasRec) for (const rel of new Set([...rDiff, ...rHead, ...rDirty])) if (!isExemptDocOrAssetPath(rel)) extraUnrec.push(join(rt, rel));
    extraRepos.push({ repoTop: rt, baseTree: bt, repoTree: rTree, repoDiff: rDiff, repoHeadDiff: rHead, repoHasReceipt: hasRec });
  }
  for (const ft of baseline?.failedTrees ?? []) {
    if (!ft || seenTops.has(ft) || (curTop && ft === curTop)) continue;
    fpUnavail = true;
    for (const rel of readGitLedger(ft).allDirtyFiles.filter((f) => !f.endsWith("/") && !isExemptDocOrAssetPath(f))) extraUnrec.push(join(ft, rel));
  }
  const ignCh = baseline?.exists ? findUnverifiedIgnoredWrites(baseline, { allowWorkerVerified: isWorker }).changedEntries : [];
  const localIgn = ignCh.filter((e) => !curTop || !e.gitTop || e.gitTop === curTop);
  const extraIgn = ignCh.filter((e) => Boolean(curTop && e.gitTop && e.gitTop !== curTop));
  for (const e of extraIgn) extraUnrec.push(e.absPath);
  const scopedLines = (baseline?.matchedTree && curTree) ? diffStatLinesForTrees(cwd, baseline.matchedTree, curTree, dataDir, { scopeKey: baseKey }) : null;
  return { curTop, fpUnavail, diffCh, headCh, extraUnrec, extraRepos, localIgn, extraIgn, scopedLines };
}
function filterOwnedExtraRepos({ extraRepos = [], extraUnrec = [], extraIgn = [], transcriptPath = "", curTop = null, curCwd = null, curLedger = null, claimedModRaw = [], dataDir }) {
  const claimBase = curTop || curCwd || process.cwd();
  const inRepoClaimed = (repoTop) => {
    if (!repoTop) return [];
    return (Array.isArray(claimedModRaw) ? claimedModRaw : [])
      .map((f) => {
        const s = String(f ?? "").trim();
        if (!s) return "";
        const abs = isAbsolute(s) ? s : resolve(claimBase, s);
        return normalizeRelPath(abs, repoTop);
      })
      .filter((r) => r && !isAbsolute(r) && !r.startsWith("/") && r !== ".." && !r.startsWith("../"));
  };
  const repoLedgerCache = new Map();
  const ledgerForExtraRepo = (repoTop) => {
    if (!curLedger?.available || !transcriptPath) return null;
    if (curTop && repoTop === curTop) return curLedger;
    if (!repoLedgerCache.has(repoTop)) repoLedgerCache.set(repoTop, readTurnLedger(transcriptPath, repoTop, { dataDir }));
    return repoLedgerCache.get(repoTop);
  };
  const activeExtraRepos = extraRepos.filter((r) => {
    const rl = ledgerForExtraRepo(r.repoTop);
    if (!rl?.available) return true;
    return Boolean(rl.hasInRepoNonExemptWrite || rl.lastInRepoWriteStepIndex >= 0 || inRepoClaimed(r.repoTop).length > 0);
  });
  const activeExtraTops = new Set(activeExtraRepos.map((r) => r.repoTop));
  const extraIgnPaths = new Set((extraIgn ?? []).map((e) => e.absPath));
  const filteredExtraUnrec = extraUnrec.filter((p) => {
    if (!curLedger?.available || extraIgnPaths.has(p)) return true;
    for (const r of extraRepos) {
      if (p.startsWith(`${r.repoTop}/`) && !activeExtraTops.has(r.repoTop)) return false;
    }
    return true;
  });
  return { inRepoClaimed, ledgerForExtraRepo, activeExtraRepos, filteredExtraUnrec };
}
export function createMcpServerHandler(defaults = {}) {
  const textResult = (text, isError = false, host = HOSTS.ANTIGRAVITY) => ({ content: [{ type: "text", text: translateHostToolNames(String(text), host) }], ...(isError ? { isError: true } : {}) });
  function callTool(name, args = {}) {
    const ctx = resolveCallContext(name, args, defaults);
    if (ctx.error) return textResult(`[MCP 컨텍스트 거부] ${ctx.error}`, true, defaults.host ?? HOSTS.ANTIGRAVITY);
    if (name === "verify_completion") {
      const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(ctx.cwd) }, gitLedger = readGitLedger(ctx.cwd), testInfra = detectTestInfrastructure(ctx.cwd);
      const ledger = ctx.transcriptPath ? readTurnLedger(ctx.transcriptPath, ctx.cwd, { dataDir: ctx.dataDir }) : null;
      const baseKey = ctx.baselineKey || ctx.conversationId, baseline = baseKey ? readTurnBaseline(baseKey, ctx.dataDir, ctx.cwd) : null;
      const objOpts = baseKey ? { scopeKey: baseKey } : { ephemeral: true };
      const meta = resolveGitPathsAndHead(ctx.cwd);
      const curTree = computeWorktreeFingerprint(ctx.cwd, ctx.dataDir, meta ? { ...objOpts, gitPaths: meta } : objOpts);
      const isWorker = ctx.host === HOSTS.ANTIGRAVITY && Boolean(baseKey && ctx.conversationId && ctx.conversationId !== baseKey);
      const { curTop, fpUnavail, diffCh, headCh, extraUnrec, extraRepos, localIgn, extraIgn, scopedLines } = collectRepoVerificationDelta({ cwd: ctx.cwd, dataDir: ctx.dataDir, baseKey, baseline, meta, curTree, isWorker, objOpts });
      const claimedModRaw = Array.isArray(args?.modified_files) ? args.modified_files : [];
      const { inRepoClaimed, ledgerForExtraRepo, activeExtraRepos, filteredExtraUnrec } = filterOwnedExtraRepos({
        extraRepos, extraUnrec, extraIgn, transcriptPath: ctx.transcriptPath, curTop, curCwd: ctx.cwd, curLedger: ledger, claimedModRaw, dataDir: ctx.dataDir,
      });
      const curClaimedInRepo = inRepoClaimed(curTop);
      const untouchedCurRepo = Boolean(
        ledger?.available && curTop && !ledger.hasInRepoNonExemptWrite && ledger.lastInRepoWriteStepIndex < 0 && curClaimedInRepo.length === 0 && localIgn.length === 0,
      );
      const preVKeys = [...new Set([ledger?.lastFailedVerifyKey, ledger?.lastFailedPlannerVerifyKey, ledger?.lastPassVerifyKey, ledger?.lastPassPlannerVerifyKey, ledger?.lastVerifyKey].filter(Boolean))];
      const preLastFail = (ledger?.lastFailedVerifyStepIndex ?? -1) >= 0 && (ledger?.lastFailedVerifyStepIndex ?? -1) >= (ledger?.lastVerifyStepIndex ?? -1);
      const preHasPassExec = Boolean(ledger?.available && (ledger.verificationCommands?.length ?? 0) > 0 && !preLastFail);
      const resolveVerifiedDiffForCurRepo = () => {
        if (untouchedCurRepo) return [];
        if (!curTree || !baseline?.matchedTree || !ctx.conversationId || !ledger?.available) return diffCh;
        if (!ledger.hasInRepoNonExemptWrite || ledger.lastInRepoWriteStepIndex < 0 || (ledger.lastVerifyStepIndex ?? -1) <= ledger.lastInRepoWriteStepIndex) return diffCh;
        let rec = { found: false, tree: null };
        for (const vk of preVKeys) { const f = readVerifyTree(ctx.conversationId, vk, ctx.dataDir, ctx.cwd); if (f.found) { rec = f; break; } }
        if (!rec.found && preHasPassExec) rec = readLatestVerifyTree(ctx.conversationId, ctx.dataDir, ctx.cwd);
        if (!rec.found || !rec.tree || rec.tree === curTree) return diffCh;
        const changedSinceVerify = diffTreesChangedFiles(ctx.cwd, rec.tree, curTree, ctx.dataDir, { scopeKey: baseKey });
        if (!Array.isArray(changedSinceVerify) || !changedSinceVerify.length) return diffCh;
        const owned = new Set([...(ledger.inRepoModifiedFiles ?? []), ...curClaimedInRepo].filter((f) => !isExemptDocOrAssetPath(f)));
        if (!owned.size) return diffCh;
        const nonExSince = changedSinceVerify.filter((f) => !isExemptDocOrAssetPath(f));
        if (!nonExSince.length || !nonExSince.every((f) => !owned.has(f))) return diffCh;
        const upToVerify = diffTreesChangedFiles(ctx.cwd, baseline.matchedTree, rec.tree, ctx.dataDir, { scopeKey: baseKey }) ?? [];
        return [...new Set([...upToVerify, ...owned])];
      };
      const effDiffCh = resolveVerifiedDiffForCurRepo();
      const effHeadCh = untouchedCurRepo ? [] : headCh;
      const effLocalIgn = untouchedCurRepo ? [] : localIgn;
      const curNonEx = [...new Set([...effDiffCh, ...effHeadCh])].filter((f) => !isExemptDocOrAssetPath(f));
      const claimedRuns = Array.isArray(args?.verification_runs) ? args.verification_runs : [];
      const hasClaim = claimedRuns.some((r) => (r?.outcome === "pass" || r?.outcome === "expected_fail") && String(r?.command ?? "").trim());
      const incExtra = !curTop || !curNonEx.length || !hasClaim || fpUnavail;
      const baseChanged = [...new Set([...effDiffCh, ...effHeadCh, ...effLocalIgn.map((e) => (curTop && e.gitTop === curTop ? e.relPath : e.absPath)), ...(incExtra ? filteredExtraUnrec : [])])];
      const effGit = untouchedCurRepo
        ? (gitLedger?.available ? { ...gitLedger, modifiedFiles: [], untrackedFiles: [], allDirtyFiles: [], diffStatLines: 0 } : gitLedger)
        : (scopedLines !== null && gitLedger?.available ? { ...gitLedger, diffStatLines: scopedLines } : gitLedger);
      const decision = decideVerificationGate({ claim: args, ledger, gitLedger: effGit, baselineChangedFiles: baseChanged, fingerprintUnavailable: untouchedCurRepo ? false : fpUnavail, config: cfg, testInfra });
      const workerDefer = !decision.passed && isWorker && decision.violations.length > 0 && decision.violations.every((v) => v.rule === "R9");
      let finalDecision = decision;
      if (decision.passed || workerDefer) {
        const isRed = decision.verificationMode === "expected_fail";
        const hasExec = Boolean(ledger?.available && (isRed ? ((ledger.failedVerifyCommands?.length ?? 0) + (ledger.verificationCommands?.length ?? 0)) > 0 : (ledger.verificationCommands?.length ?? 0) > 0));
        const vKeys = [...new Set((isRed ? [ledger?.lastFailedVerifyKey, ledger?.lastFailedPlannerVerifyKey] : []).concat([ledger?.lastPassVerifyKey, ledger?.lastPassPlannerVerifyKey, ledger?.lastVerifyKey]).filter(Boolean))];
        const lastFail = (ledger?.lastFailedVerifyStepIndex ?? -1) >= 0 && (ledger?.lastFailedVerifyStepIndex ?? -1) >= (ledger?.lastVerifyStepIndex ?? -1);
        const allowLatest = isRed ? hasExec : (hasExec && !lastFail);
        const pending = [];
        const checkRepo = (tCwd, tTree, nonEx, isExtra, issue, repoLedger = ledger) => {
          let rec = { found: false, tree: null }, hasOther = false;
          if (ctx.conversationId) {
            for (const vk of vKeys) { const f = readVerifyTree(ctx.conversationId, vk, ctx.dataDir, tCwd); if (f.found) { rec = f; break; } }
            if (!rec.found && allowLatest) { const l = readLatestVerifyTree(ctx.conversationId, ctx.dataDir, tCwd); rec = l; hasOther = Boolean(l.hasOtherRepo); }
          }
          if (rec.found) {
            if (rec.tree === null) return false;
            const changedSinceVerify = (tTree && rec.tree !== tTree) ? diffTreesChangedFiles(tCwd, rec.tree, tTree, ctx.dataDir, { scopeKey: baseKey }) : [];
            const onlyEx = Array.isArray(changedSinceVerify) && changedSinceVerify.length > 0 && changedSinceVerify.every((f) => isExemptDocOrAssetPath(f));
            const foreignOnly = (() => {
              if (!Array.isArray(changedSinceVerify) || !changedSinceVerify.length) return false;
              if (!repoLedger?.available || !repoLedger.hasInRepoNonExemptWrite || repoLedger.lastInRepoWriteStepIndex < 0) return false;
              if ((repoLedger.lastVerifyStepIndex ?? -1) <= repoLedger.lastInRepoWriteStepIndex) return false;
              const owned = new Set([...(repoLedger.inRepoModifiedFiles ?? []), ...inRepoClaimed(tCwd)].filter((f) => !isExemptDocOrAssetPath(f)));
              if (!owned.size) return false;
              const nonExSince = changedSinceVerify.filter((f) => !isExemptDocOrAssetPath(f));
              return nonExSince.length > 0 && nonExSince.every((f) => !owned.has(f));
            })();
            if (tTree && (rec.tree === tTree || onlyEx)) { if (issue) pending.push({ tree: tTree, diag: { conversationId: ctx.conversationId, tier: decision.tier, host: ctx.host } }); return true; }
            if (tTree && foreignOnly) return true;
            return !tTree;
          }
          if (hasExec && hasOther) return false;
          if (!hasExec && tTree && nonEx.length) {
            if (isExtra || decision.verificationMode !== "not_applicable") return false;
            if (issue) pending.push({ tree: tTree, diag: { conversationId: ctx.conversationId, tier: decision.tier, host: ctx.host, fallback: true } });
          }
          return true;
        };
        let treeMis = untouchedCurRepo ? false : Boolean(curTree && !checkRepo(ctx.cwd, curTree, curNonEx, false, true, ledger)), fpFail = untouchedCurRepo ? false : fpUnavail;
        for (const r of activeExtraRepos) {
          if (!r.repoTree) { fpFail = true; continue; }
          if (r.repoTree === r.baseTree || r.repoHasReceipt || (r.repoDiff.length && r.repoDiff.every((f) => isExemptDocOrAssetPath(f)))) continue;
          const nonEx = [...new Set([...r.repoDiff, ...r.repoHeadDiff])].filter((f) => !isExemptDocOrAssetPath(f));
          if (!checkRepo(r.repoTop, r.repoTree, nonEx, true, !curTop || untouchedCurRepo, ledgerForExtraRepo(r.repoTop))) treeMis = true;
        }
        const canMarkIgn = !hasExec || !curTree || pending.length > 0 || !treeMis;
        let nativeRes = null;
        const env = defaults.env ?? process.env, nMode = resolveNativeGateMode(env, cfg);
        const hasWork = !untouchedCurRepo && (curNonEx.length > 0 || (decision.risk?.nonExemptFiles?.length ?? 0) > 0);
        if (!treeMis && !fpFail && decision.verificationMode === "pass" && curTop && curTree && hasWork) {
          const cmds = claimedRuns.filter((r) => r?.outcome === "pass" && String(r?.command ?? "").trim()).map((r) => String(r.command).trim());
          const invoke = nMode === "force" || (nMode === "auto" && resolveNativeHarnessBinary(env, cfg).available && cmds.length > 0 && cmds.every((c) => classifyCommand(c) === "verification"));
          if (invoke && cmds.length) {
            const baseRef = resolveSafeBaseRefForNative(curTop, baseline);
            const plan = planNativeVerifyExecution({ repoRoot: curTop, changedFiles: curNonEx.length ? curNonEx : (decision.risk?.nonExemptFiles ?? []), commands: cmds, baseRef, env, config: cfg });
            nativeRes = runNativeVerify({ cwd: curTop, commands: plan.effectiveCommands, baseRef, dataDir: ctx.dataDir, env, config: cfg, allowTestMutation: true, allowUnstructured: true, timeoutMs: plan.timeoutMs });
            if (!nativeRes.skipped && !nativeRes.passed && nMode === "auto" && !testInfra?.detected && nativeRes.failureKind === "verify_command_failed" && /\b(?:NO TESTS RAN|collected 0 items|no test files)\b/i.test(String(nativeRes.error ?? ""))) {
              nativeRes = { ...nativeRes, skipped: true, passed: true, reason: "empty_runner_auto_fallback" };
            }
          }
        }
        if (nativeRes && !nativeRes.skipped && !nativeRes.passed) {
          finalDecision = applyNativeVerificationToDecision(workerDefer ? { ...decision, violations: [] } : decision, { ...nativeRes, formattedMessage: formatNativeFailureMessage(nativeRes) });
        } else if (!treeMis && !fpFail) {
          const nDiag = nativeRes?.passed && nativeRes.nativeReceipt ? { nativeReceipt: nativeRes.nativeReceipt } : {};
          for (const it of pending) { try { (workerDefer ? writeWorkerTreeReceiptForOid : writeTreeReceiptForOid)(...(workerDefer ? [baseKey, it.tree, ctx.dataDir, { ...it.diag, ...nDiag }] : [it.tree, ctx.dataDir, { ...it.diag, ...nDiag }])); } catch {} }
          if (baseKey && effLocalIgn.length && canMarkIgn) { try { markIgnoredWritesVerified(baseKey, effLocalIgn.map((e) => e.absPath), ctx.dataDir, workerDefer ? { workerOnly: true } : {}); } catch {} }
          finalDecision = workerDefer
            ? applyNativeVerificationToDecision({ ...decision, passed: true, violations: [], auditDeferredToParent: true, receiptText: `[완료 검증 통과 (감사 부모 이관)] 위험 등급 ${decision.tier}, 워커 검증(R1~R8) 확인 완료.` }, nativeRes)
            : (nativeRes && !nativeRes.skipped ? applyNativeVerificationToDecision(decision, nativeRes) : decision);
        } else {
          const vs = [...(workerDefer ? [] : decision.violations), { rule: "R6", message: fpFail ? "작업 트리 지문을 계산할 수 없어 검증 시점 트리와 현재 트리의 일치를 증명할 수 없습니다." : "마지막 검증 뒤 작업 트리가 바뀌었다. 검증이 추적 파일을 고쳤거나 검증 뒤 수정했다. 다시 실행하라" }];
          finalDecision = { ...decision, passed: false, violations: vs, receiptText: `[완료 검증 반려] 위반 ${vs.length}건:\n${vs.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}` };
        }
      }
      const dh = computeRuntimeCodeHash(), drifted = Boolean(BOOT_RUNTIME_HASH && dh && BOOT_RUNTIME_HASH !== dh);
      if (baseKey) { try { recordTurnGateOutcome(baseKey, { passed: finalDecision.passed, rules: [...new Set((finalDecision.violations ?? []).map((v) => v?.rule).filter(Boolean))], summary: (finalDecision.violations ?? []).map((v) => `[${v.rule}] ${v.message}`).join("; "), serverRuntimeHash: BOOT_RUNTIME_HASH, diskRuntimeHash: dh, codeDrifted: drifted }, ctx.dataDir); } catch {} }
      const notice = drifted ? `\n[자가 진단] 상주 MCP 서버 코드 불일치(server=${BOOT_RUNTIME_HASH}, disk=${dh}).` : "";
      return textResult(`${finalDecision.receiptText}${notice}\n${JSON.stringify({ passed: finalDecision.passed, tier: finalDecision.tier, violations: finalDecision.violations, ...(finalDecision.auditDeferredToParent ? { auditDeferredToParent: true } : {}), ...(finalDecision.nativeGate ? { nativeGate: finalDecision.nativeGate } : {}) })}`, !finalDecision.passed, ctx.host);
    }
    if (name === "manage_handoff") {
      const act = String(args.action ?? ""), gl = readGitLedger(ctx.cwd);
      const ledger = ctx.transcriptPath ? readTurnLedger(ctx.transcriptPath, ctx.cwd, { dataDir: ctx.dataDir }) : null;
      if (act === "save") {
        const s = saveHandoffSnapshot({ cwd: ctx.cwd, gitRoot: gl.gitRoot, gitLedger: gl, ledger, objective: args.objective, verifiedFacts: args.verified_facts, remainingTasks: args.remaining_tasks, failedApproaches: args.failed_approaches, openRisks: args.open_risks, pinOwner: args.pin_owner, host: ctx.host, dataDir: ctx.handoffDataDir });
        return s.ok ? textResult(`${s.message}\n${JSON.stringify({ ok: true, snapshotId: s.snapshotId })}`, false, ctx.host) : textResult(`[핸드오프 저장 실패] ${s.error}`, true, ctx.host);
      }
      if (act === "load") { const l = loadHandoffSnapshot({ cwd: ctx.cwd, gitRoot: gl.gitRoot, snapshotId: args.snapshot_id, gitLedger: gl, dataDir: ctx.handoffDataDir }); return l.ok ? textResult(l.formattedText, false, ctx.host) : textResult(`[핸드오프 불러오기 실패] ${l.error}`, true, ctx.host); }
      if (act === "list" || act === "list_pinned") return textResult(JSON.stringify(listHandoffSnapshots({ cwd: ctx.cwd, gitRoot: gl.gitRoot, dataDir: ctx.handoffDataDir, pinnedOnly: act === "list_pinned" }), null, 2), false, ctx.host);
      if (act === "pin" || act === "unpin") { const r = setHandoffPin({ cwd: ctx.cwd, gitRoot: gl.gitRoot, snapshotId: args.snapshot_id, pinned: act === "pin", pinOwner: args.pin_owner, dataDir: ctx.handoffDataDir }); return textResult(JSON.stringify(r, null, 2), !r.ok, ctx.host); }
      if (act === "clear") return textResult(JSON.stringify(clearHandoffSnapshots({ cwd: ctx.cwd, gitRoot: gl.gitRoot, dataDir: ctx.handoffDataDir }), null, 2), false, ctx.host);
      return textResult(`지원하지 않는 manage_handoff action: ${act}`, true, ctx.host);
    }
    if (name === "manage_squad" || name === "manage_ulw") {
      const act = String(args.action ?? "");
      try {
        if (act === "runners") return textResult(JSON.stringify(inspectUlwReadiness({ env: defaults.env ?? process.env, root: ctx.cwd }), null, 2), false, ctx.host);
        if (act === "plan") {
          const res = planUlwRun({ ...(args.spec ?? {}), env: defaults.env ?? process.env });
          return textResult(JSON.stringify(res, null, 2), !res.ok, ctx.host);
        }
        if (act === "start_detached") {
          const spec = args.spec ?? {};
          const p = planUlwRun({ ...spec, env: defaults.env ?? process.env });
          if (!p.ok) return textResult(JSON.stringify(p, null, 2), true, ctx.host);
          const bg = spawnDetachedUlwRun({ repoRoot: ctx.cwd, specObj: spec, runId: args.run_id || spec.runId || `ulw-${Date.now().toString(36)}`, dataDir: ctx.dataDir, env: defaults.env ?? process.env });
          return textResult(JSON.stringify(bg, null, 2), !bg.ok, ctx.host);
        }
        if (act === "status") {
          const st = loadUlwRunState({ repoRoot: ctx.cwd, runId: args.run_id, dataDir: ctx.dataDir });
          return st ? textResult(JSON.stringify({ ok: true, state: st }, null, 2), false, ctx.host) : textResult(JSON.stringify({ ok: false, code: "ERR_RUN_NOT_FOUND" }), true, ctx.host);
        }
        if (act === "verify_citations") {
          const vc = verifyCitationSpans(ctx.cwd, args.citations ?? []);
          return textResult(JSON.stringify(vc, null, 2), !vc.ok, ctx.host);
        }
        if (act === "library_list") return textResult(JSON.stringify(listGraphTemplates({ cwd: ctx.cwd, env: defaults.env ?? process.env }), null, 2), false, ctx.host);
        if (act === "library_save") return textResult(JSON.stringify(saveGraphTemplate({ name: args.name, definition: args.spec, scope: args.scope || "project", cwd: ctx.cwd, env: defaults.env ?? process.env }), null, 2), false, ctx.host);
        if (act === "library_load") return textResult(JSON.stringify(loadGraphTemplate({ name: args.name, vars: args.vars ?? {}, suffix: args.suffix, cwd: ctx.cwd, env: defaults.env ?? process.env }), null, 2), false, ctx.host);
        if (act === "library_delete") {
          const del = deleteGraphTemplate({ name: args.name, scope: args.scope || "project", cwd: ctx.cwd, env: defaults.env ?? process.env });
          return textResult(JSON.stringify(del, null, 2), !del.ok, ctx.host);
        }
        return textResult(`지원하지 않는 ${name} action: ${act}`, true, ctx.host);
      } catch (e) {
        return textResult(JSON.stringify({ ok: false, code: e?.code || "ERR_ULW", error: String(e?.message ?? e) }), true, ctx.host);
      }
    }
    return textResult(`알 수 없는 도구: ${name}`, true, ctx.host);
  }
  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;
    if (method === "notifications/initialized") return null;
    if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: SERVER_INFO } };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") { try { return { jsonrpc: "2.0", id, result: callTool(params?.name, params?.arguments ?? {}) }; } catch (e) { return { jsonrpc: "2.0", id, result: textResult(`[MCP 내부 오류] ${String(e?.message ?? e).slice(0, 300)}`, true, defaults.host ?? HOSTS.ANTIGRAVITY) }; } }
    return id !== undefined ? { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } } : null;
  }
  const fn = (m) => handleMessage(m);
  return Object.assign(fn, { handleMessage, callTool, tools: TOOLS });
}

const outJson = (obj, code = 0) => { process.stdout.write(JSON.stringify(obj) + "\n"); return code; };
const parseCsv = (s) => String(s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

function runCliVerify(argv) {
  let cwd = process.cwd(), dataDir, verifyCmd = "", assessment = "", cid = "", rootCid = "", tp = "";
  const mod = [], insp = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (v === undefined) return outJson({ ok: false, passed: false, error: `옵션 값 누락: ${k}` }, 1);
    if (k === "--cwd") cwd = v; else if (k === "--data-dir") dataDir = v; else if (k === "--modified") mod.push(...parseCsv(v));
    else if (k === "--inspected") insp.push(...parseCsv(v)); else if (k === "--verify-cmd") verifyCmd = v; else if (k === "--assessment") assessment = v;
    else if (k === "--conversation-id") cid = v; else if (k === "--root-conversation-id") rootCid = v; else if (k === "--transcript") tp = v;
    else return outJson({ ok: false, passed: false, error: `알 수 없는 옵션: ${k}` }, 1);
    i++;
  }
  const rCwd = resolve(cwd), dDir = dataDir ? resolve(dataDir) : defaultDataDir();
  if (hasUnsafePathSymlink(rCwd) || hasUnsafePathSymlink(dDir) || (tp && hasUnsafePathSymlink(tp))) return outJson({ ok: false, passed: false, error: "심볼릭 링크 경로는 허용되지 않습니다." }, 1);
  if (!verifyCmd.trim() || classifyCommand(verifyCmd) !== "verification") return outJson({ ok: false, passed: false, error: "허용되지 않는 검증 명령입니다.", violations: [{ rule: "R5", message: "허용되지 않는 검증 명령입니다." }] }, 1);
  const baseKey = rootCid || cid || "", isWorker = Boolean(rootCid && cid && rootCid !== cid), objOpts = baseKey ? { scopeKey: baseKey } : { ephemeral: true };
  const preTree = computeWorktreeFingerprint(rCwd, dDir, objOpts);
  const rawTo = Number(process.env.HSTACK_VERIFY_TIMEOUT_MS), expTo = Number.isFinite(rawTo) && rawTo >= 1000 ? rawTo : null;
  const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(rCwd) }, meta = resolveGitPathsAndHead(rCwd), curTop = meta?.top ?? null;
  const baseline = baseKey ? readTurnBaseline(baseKey, dDir, rCwd) : null;
  const nMode = resolveNativeGateMode(process.env, cfg), nBin = resolveNativeHarnessBinary(process.env, cfg);
  if (nMode === "force" && !nBin.available) return outJson({ ok: false, passed: false, exitCode: 1, error: `genius-harness 바이너리 없음(${nBin.reason})`, violations: [{ rule: "R6", message: "네이티브 검증 바이너리 누락" }] }, 1);
  const runShell = (toMs) => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; return spawnSync("sh", ["-c", verifyCmd], { cwd: rCwd, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: toMs }); };
  let nativeRes = null, nativeFail = null, executed = false;
  if (nMode !== "off" && nBin.available && curTop) {
    const baseRef = resolveSafeBaseRefForNative(curTop, baseline);
    const dCh = (baseline?.matchedTree && preTree && baseline.matchedTree !== preTree) ? (diffTreesChangedFiles(rCwd, baseline.matchedTree, preTree, dDir, { scopeKey: baseKey }) ?? []) : [];
    const hCh = baseline?.matchedHead ? diffHeadChangedFiles(rCwd, baseline.matchedHead, meta?.head) : [];
    const preNonEx = [...new Set([...dCh, ...hCh, ...mod])].filter((f) => !isExemptDocOrAssetPath(f));
    const plan = planNativeVerifyExecution({ repoRoot: curTop, changedFiles: preNonEx, commands: [verifyCmd], baseRef, env: process.env, config: cfg, explicitTimeoutMs: expTo });
    if (plan.narrowed) {
      const fr = runShell(Math.max(expTo ?? 120_000, plan.timeoutMs));
      if (fr.error || fr.signal || fr.status !== 0) return outJson({ ok: false, passed: false, exitCode: fr.status ?? 1, error: "검증 명령 실패", violations: [{ rule: "R7", message: `검증 명령 실패(exit=${fr.status ?? 1})` }] }, 1);
      const midTree = computeWorktreeFingerprint(rCwd, dDir, objOpts);
      if (!preTree || !midTree || preTree !== midTree) return outJson({ ok: false, passed: false, exitCode: 86, error: "전체 검증 중 트리 변조", violations: [{ rule: "R6", message: "검증 도중 추적 파일이 변경되었습니다." }] }, 1);
      executed = true;
    }
    nativeRes = runNativeVerify({ cwd: rCwd, commands: plan.effectiveCommands, baseRef, dataDir: dDir, env: process.env, config: cfg, allowTestMutation: true, allowUnstructured: true, timeoutMs: plan.timeoutMs });
    if (nativeRes.executed) executed = true;
    if (!nativeRes.skipped && !nativeRes.passed) {
      nativeFail = nativeRes;
      if (["tree_mutated_exit_86", "verify_command_failed", "native_reentrant_blocked", "native_setup_error"].includes(nativeRes.failureKind)) {
        const m = formatNativeFailureMessage(nativeRes);
        return outJson({ ok: false, passed: false, exitCode: nativeRes.exitCode ?? 1, nativeExitCode: nativeRes.exitCode ?? 1, failureKind: nativeRes.failureKind, error: m, violations: [{ rule: nativeRes.rule || "R7", message: m }] }, 1);
      }
    } else if (nativeRes.skipped && nMode === "force") return outJson({ ok: false, passed: false, exitCode: 1, error: `강제 모드 네이티브 건너뜀(${nativeRes.reason})`, violations: [{ rule: "R6", message: "네이티브 검증 건너뜀" }] }, 1);
  }
  if (!executed && !nativeFail) {
    const r = runShell(expTo ?? 120_000);
    if (r.error || r.signal || r.status !== 0) return outJson({ ok: false, passed: false, exitCode: r.status ?? 1, error: "검증 명령 실패", violations: [{ rule: "R7", message: `검증 명령 실패(exit=${r.status ?? 1})` }] }, 1);
  }
  const postTree = computeWorktreeFingerprint(rCwd, dDir, objOpts);
  if (!preTree || !postTree || preTree !== postTree) return outJson({ ok: false, passed: false, error: "검증 전후 작업 트리 지문 불일치", violations: [{ rule: "R6", message: "검증 도중 추적 파일이 변경되었습니다." }] }, 1);
  const gl = readGitLedger(rCwd), testInfra = detectTestInfrastructure(rCwd);
  const { fpUnavail, diffCh: dCh, headCh: hCh, extraUnrec, extraRepos, localIgn, extraIgn, scopedLines } = collectRepoVerificationDelta({ cwd: rCwd, dataDir: dDir, baseKey, baseline, meta, curTree: postTree, isWorker, objOpts });
  const fbDirty = ((!baseline?.exists || fpUnavail) && gl?.available) ? gl.allDirtyFiles.filter((f) => !f.endsWith("/")) : [];
  const baseChanged = [...new Set([...dCh, ...hCh, ...fbDirty, ...localIgn.map((e) => (curTop && e.gitTop === curTop ? e.relPath : e.absPath)).filter(Boolean)])];
  const ledger = tp
    ? (() => { const r = readTurnLedger(tp, rCwd, { dataDir: dDir }); const next = Math.max(r.lastWriteStepIndex ?? 0, r.lastVerifyStepIndex ?? 0, r.lastFailedVerifyStepIndex ?? 0) + 1; return { ...r, verificationCommands: [...(r.verificationCommands ?? []), { command: verifyCmd, stepIndex: next, outcome: "pass" }], lastVerifyStepIndex: next }; })()
    : { available: true, host: HOSTS.ANTIGRAVITY, cwd: rCwd, modifiedFiles: [...new Set([...mod, ...baseChanged])], inspectedFiles: [...insp], verificationCommands: [{ command: verifyCmd, stepIndex: 2, outcome: "pass" }], failedVerifyCommands: [], destructiveSignals: [], lastWriteStepIndex: 1, lastVerifyStepIndex: 2, lastFailedVerifyStepIndex: -1, auditDispatched: false, auditVerdict: null, lastAuditStepIndex: -1 };
  const cliExtraUnrec = tp
    ? filterOwnedExtraRepos({ extraRepos, extraUnrec, extraIgn, transcriptPath: tp, curTop, curCwd: rCwd, curLedger: ledger, claimedModRaw: mod, dataDir: dDir }).filteredExtraUnrec
    : extraUnrec;
  const extraVs = cliExtraUnrec.length ? [{ rule: "R2", message: `추가 저장소/무시 파일 미검증 변경: ${cliExtraUnrec.slice(0, 5).join(", ")}` }] : [];
  if (!tp && testInfra?.detected && isSyntaxOnlyVerifyChain(verifyCmd)) extraVs.push({ rule: "R8", message: `테스트 인프라 감지됨: 단순 구문 검사(${verifyCmd.trim()}) 대신 실제 테스트를 실행하세요.` });
  const decision = decideVerificationGate({ claim: { modified_files: mod, inspected_files: insp, verification_runs: [{ command: verifyCmd, outcome: "pass" }], unverified_scope: [], self_assessment: assessment || `CLI verify 통과: ${verifyCmd}` }, ledger, gitLedger: scopedLines !== null && gl?.available ? { ...gl, diffStatLines: scopedLines } : gl, baselineChangedFiles: baseChanged, fingerprintUnavailable: fpUnavail, config: cfg, testInfra });
  const vs = [...(decision.violations ?? []), ...extraVs, ...(nativeFail ? [{ rule: nativeFail.rule || "R7", message: formatNativeFailureMessage(nativeFail) }] : [])];
  const ok = decision.passed && !extraVs.length && !fpUnavail && !nativeFail;
  const defer = !ok && !extraVs.length && !fpUnavail && !nativeFail && isWorker && vs.length > 0 && vs.every((v) => v.rule === "R9");
  if (!ok && !defer) return outJson({ ok: false, passed: false, tier: decision.tier, violations: vs, receiptText: decision.receiptText, ...(nativeFail ? { exitCode: nativeFail.exitCode ?? 1, failureKind: nativeFail.failureKind, error: formatNativeFailureMessage(nativeFail) } : {}) }, 1);
  const nRec = nativeRes?.passed && nativeRes.nativeReceipt ? nativeRes.nativeReceipt : null;
  const nSum = nRec ? { backend: nRec.backend, diffGuardClean: nRec.diffGuardClean, revertProved: nRec.revertProved, receiptHash: nRec.receiptHash, receiptId: nRec.receiptId, policyHash: nRec.policyHash } : undefined;
  const diag = { conversationId: cid || "cli-verify", tier: decision.tier, host: HOSTS.ANTIGRAVITY, via: "cli-verify", ...(nRec ? { nativeReceipt: nRec } : {}) };
  (defer ? writeWorkerTreeReceiptForOid : writeTreeReceiptForOid)(...(defer ? [baseKey, postTree, dDir, diag] : [postTree, dDir, diag]));
  if (baseKey && localIgn.length) { try { markIgnoredWritesVerified(baseKey, localIgn.map((e) => e.absPath), dDir, defer ? { workerOnly: true } : {}); } catch {} }
  if (baseKey && !defer) { try { recordTurnGateOutcome(baseKey, { passed: true }, dDir); } catch {} }
  return outJson({ ok: true, passed: true, tier: decision.tier, treeOid: postTree, receiptKind: defer ? "worker" : "tree", ...(defer ? { auditDeferredToParent: true } : {}), violations: [], ...(nSum ? { nativeGate: nSum } : {}) }, 0);
}

async function runCliRelay(argv) {
  let cwd = process.cwd(), dataDir, objective = "자동 세대 교체 인수인계", pinOwner = "relay", model = "inherit", title = "", archive = false, depth = 0;
  const facts = [], tasks = [], failed = [], risks = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--archive-current") { archive = true; continue; }
    const v = argv[i + 1];
    if (v === undefined) return outJson({ ok: false, relayed: false, error: `옵션 값 누락: ${k}` }, 1);
    if (k === "--cwd") cwd = v; else if (k === "--data-dir") dataDir = v; else if (k === "--objective") objective = v;
    else if (k === "--fact") facts.push(v); else if (k === "--task") tasks.push(v); else if (k === "--failed") failed.push(v);
    else if (k === "--risk") risks.push(v); else if (k === "--pin-owner") pinOwner = v; else if (k === "--relay-depth") depth = Math.max(0, Math.floor(Number(v) || 0));
    else if (k === "--model") model = v; else if (k === "--title") title = v; else return outJson({ ok: false, relayed: false, error: `알 수 없는 옵션: ${k}` }, 1);
    i++;
  }
  const rCwd = resolve(cwd), dDir = dataDir ? resolve(dataDir) : defaultDataDir();
  if (hasUnsafePathSymlink(rCwd) || hasUnsafePathSymlink(dDir)) return outJson({ ok: false, relayed: false, error: "심볼릭 링크 경로 금지" }, 1);
  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS ?? "").trim();
  if (lsAddr && (!LOOPBACK_RE.test(lsAddr) || Number(LOOPBACK_RE.exec(lsAddr)[1]) > 65535)) return outJson({ ok: false, relayed: false, error: "루프백 호스트:포트만 허용됩니다." }, 1);
  let activeDepth = 0;
  try { const l = listHandoffSnapshots({ cwd: rCwd, dataDir: dataDir ?? null }).snapshots; activeDepth = Math.max(0, Math.floor(Number((l.find((s) => !s.auto) ?? l[0])?.relayDepth ?? 0) || 0)); } catch {}
  const effDepth = Math.max(depth, activeDepth);
  if (effDepth >= MAX_RELAY_DEPTH) return outJson({ ok: false, relayed: false, relayDepth: effDepth, error: `relayDepth 상한(${MAX_RELAY_DEPTH}) 도달` }, 1);
  const nextDepth = lsAddr ? effDepth + 1 : effDepth;
  const hoDir = join(resolveSharedHandoffBaseDir(dataDir ?? null), computeWorkspaceKey(rCwd)), latestP = join(hoDir, "latest.json");
  const prevLatest = existsSync(latestP) && !isSymlink(latestP) ? (() => { try { return readFileSync(latestP, "utf8"); } catch { return null; } })() : null;
  const saved = saveHandoffSnapshot({ cwd: rCwd, objective, verifiedFacts: facts, remainingTasks: tasks, failedApproaches: failed, openRisks: risks, pinOwner, host: process.env.HSTACK_HOST || HOSTS.ANTIGRAVITY, dataDir: dataDir ?? null, relayDepth: nextDepth });
  if (!saved.ok) return outJson({ ok: false, relayed: false, error: saved.error }, 1);
  if (!lsAddr) return outJson({ ok: true, relayed: false, snapshotId: saved.snapshotId, relayDepth: nextDepth, message: "핀 고정 스냅샷 저장 완료(LS 주소 미설정)." }, 0);
  const rollback = () => { try { rmSync(join(hoDir, `${saved.snapshotId}.json`), { force: true }); if (prevLatest !== null) writeFileAtomic(latestP, prevLatest, 0o600); else rmSync(latestP, { force: true }); } catch {} };
  const headers = { "Content-Type": "application/json", "Connect-Protocol-Version": "1", ...(process.env.ANTIGRAVITY_CSRF_TOKEN ? { "x-antigravity-csrf-token": process.env.ANTIGRAVITY_CSRF_TOKEN.trim() } : {}) };
  let created = false, nextCid = "", archived = false;
  try {
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
      method: "POST", headers, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ ...(process.env.ANTIGRAVITY_PROJECT_ID ? { projectId: process.env.ANTIGRAVITY_PROJECT_ID.trim() } : {}), title: title || `Relay(${nextDepth}): ${objective.slice(0, 60)}`, ...(model !== "inherit" ? { model } : {}), tags: ["hstack-relay"], prompt: [{ text: `자동 세대 교체(depth=${nextDepth}): 먼저 manage_handoff(action:"load", snapshot_id:"${saved.snapshotId}")를 호출한 뒤 목표(${objective})를 완수하세요.` }] }),
    });
    if (!res.ok) { rollback(); return outJson({ ok: false, relayed: false, relayDepth: effDepth, error: `CreateConversation 실패(${res.status})` }, 1); }
    const j = await res.json().catch(() => ({}));
    nextCid = String(j?.conversation?.id ?? j?.id ?? ""); created = true;
    if (archive && process.env.ANTIGRAVITY_CONVERSATION_ID) {
      try { archived = (await fetch(`http://${lsAddr}/product.v1.ConversationService/UpdateConversation`, { method: "POST", headers, body: JSON.stringify({ conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID.trim(), annotations: { archived: true } }), signal: AbortSignal.timeout(10_000) })).ok; } catch {}
    }
  } catch (e) { if (!created) rollback(); return outJson({ ok: false, relayed: false, relayDepth: created ? nextDepth : effDepth, error: String(e?.message ?? e).slice(0, 200) }, 1); }
  return outJson({ ok: true, relayed: true, snapshotId: saved.snapshotId, relayDepth: nextDepth, nextConversationId: nextCid, archivedPrevious: archived }, 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] === "--cli") {
    const sub = process.argv[3], argv = process.argv.slice(4);
    if (sub === "verify") process.exit(runCliVerify(argv));
    if (sub === "relay") process.exit(await runCliRelay(argv));
    if (sub === "loop2") { const { runCliLoop2 } = await import("../loop2/runner.mjs"); process.exit((await runCliLoop2(argv)).code ?? 1); }
    if (sub === "squad" || sub === "ham" || sub === "ulw") { const { runCliUlw } = await import("../ulw/engine.mjs"); process.exit((await runCliUlw(argv)).code ?? 1); }
    if (sub === "gc") {
      const o = { dryRun: false };
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--dry-run") { o.dryRun = true; continue; }
        const v = argv[i + 1]; if (v === undefined) process.exit(4);
        if (argv[i] === "--data-dir") o.dataDir = resolve(v);
        else if (argv[i] === "--max-age-hours") { const h = Math.max(1, Number(v) || 48); o.baselineTtlMs = h * 3600e3; o.checkpointTtlMs = h * 3600e3; }
        else if (argv[i] !== "--cwd" && argv[i] !== "--max-checkpoints" && argv[i] !== "--max-runs") process.exit(4);
        i++;
      }
      if (hasUnsafePathSymlink(o.dataDir ?? defaultDataDir())) process.exit(4);
      const r = runStorageGc(o);
      process.stdout.write(JSON.stringify(r, null, 2) + "\n");
      process.exit(r.ok ? 0 : 1);
    }
    if (sub === "handoff") {
      const act = argv[0] ?? "", args = { action: act, verified_facts: [], remaining_tasks: [], failed_approaches: [], open_risks: [] };
      if (!["save", "load", "list", "list_pinned", "pin", "unpin", "clear"].includes(act)) process.exit(1);
      let cwd = process.cwd(), dataDir;
      for (let i = 1; i < argv.length; i++) {
        const k = argv[i], v = argv[i + 1]; if (v === undefined) process.exit(1);
        if (k === "--cwd") cwd = v; else if (k === "--data-dir") dataDir = v; else if (k === "--id") args.snapshot_id = v;
        else if (k === "--objective") args.objective = v; else if (k === "--fact") args.verified_facts.push(v);
        else if (k === "--task") args.remaining_tasks.push(v); else if (k === "--failed") args.failed_approaches.push(v);
        else if (k === "--risk") args.open_risks.push(v); else if (k === "--pin-owner") args.pin_owner = v; else process.exit(1);
        i++;
      }
      if (hasUnsafePathSymlink(resolve(cwd)) || hasUnsafePathSymlink(dataDir ? resolve(dataDir) : defaultDataDir())) process.exit(1);
      const res = createMcpServerHandler({ cwd: resolve(cwd), host: process.env.HSTACK_HOST || HOSTS.ANTIGRAVITY, cliMode: true, ...(dataDir ? { dataDir: resolve(dataDir) } : {}) }).callTool("manage_handoff", args);
      process.stdout.write((res?.content?.[0]?.text ?? "") + "\n");
      process.exit(res?.isError ? 1 : 0);
    }
    process.exit(1);
  }
  const handler = createMcpServerHandler({ ...(process.env.HSTACK_HOST === HOSTS.CLAUDE ? { host: HOSTS.CLAUDE } : {}) });
  const send = (p, framed) => { const j = JSON.stringify(p); process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(j, "utf8")}\r\n\r\n${j}` : `${j}\n`); };
  const dispatch = (raw, framed) => {
    const req = safeParseJson(raw, null); if (!req) return;
    try { const r = handler.handleMessage(req); if (r) send(r, framed); }
    catch (e) { if (req?.id !== undefined) send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: String(e?.message ?? e).slice(0, 300) } }, framed); }
  };
  let buf = Buffer.alloc(0);
  const drain = (flush = false) => {
    while (buf.length > 0) {
      let s = 0; while (s < buf.length && (buf[s] === 0x20 || buf[s] === 0x09 || buf[s] === 0x0d || buf[s] === 0x0a)) s++;
      if (s > 0) buf = buf.subarray(s);
      if (!buf.length) break;
      if (buf.length > MAX_FRAME) { buf = Buffer.alloc(0); send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Frame exceeds maximum allowed size" } }, false); break; }
      const nl = buf.indexOf(0x0a), probe = buf.subarray(0, nl >= 0 ? Math.min(nl, 1024) : Math.min(buf.length, 1024)).toString("ascii");
      if (/^[A-Za-z][A-Za-z0-9-]*\s*:/.test(probe)) {
        const crlf = buf.indexOf("\r\n\r\n"), lf = buf.indexOf("\n\n");
        const sep = crlf >= 0 && (lf < 0 || crlf < lf) ? [crlf, 4] : (lf >= 0 ? [lf, 2] : [-1, 0]);
        if (sep[0] < 0) break;
        const cls = buf.subarray(0, sep[0]).toString("ascii").split(/\r?\n/).map((l) => /^Content-Length\s*:\s*(.*)$/i.exec(l.trim())?.[1]?.trim()).filter((v) => v !== undefined);
        if (!cls.length) { buf = buf.subarray(sep[0] + sep[1]); continue; }
        const okCl = cls.length === 1 && /^\d+$/.test(cls[0]), len = okCl ? Number(cls[0]) : -1;
        if (!okCl || !Number.isSafeInteger(len) || len < 0 || len > MAX_FRAME) {
          const rest = buf.subarray(sep[0] + sep[1]), lead = /^([ \t\r\n]*)Content-Length\s*:/i.exec(rest.subarray(0, 128).toString("latin1"));
          buf = lead ? rest.subarray(lead[1].length) : Buffer.alloc(0);
          send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid or oversized Content-Length" } }, true);
          if (!lead) break; continue;
        }
        if (buf.length < sep[0] + sep[1] + len) break;
        const body = buf.subarray(sep[0] + sep[1], sep[0] + sep[1] + len).toString("utf8");
        buf = buf.subarray(sep[0] + sep[1] + len);
        dispatch(body, true); continue;
      }
      if (nl < 0) { if (flush) { dispatch(buf.toString("utf8"), false); buf = Buffer.alloc(0); } break; }
      dispatch(buf.subarray(0, nl).toString("utf8"), false); buf = buf.subarray(nl + 1);
    }
  };
  process.stdin.on("data", (c) => { buf = Buffer.concat([buf, Buffer.isBuffer(c) ? c : Buffer.from(c, "utf8")]); drain(false); });
  process.stdin.on("end", () => drain(true));
}
