// 계층 2 거버넌스: 세션 상태, 단일 스냅샷 토큰 회계, 스래싱 판정, 200건 캡핑 자동 체크포인트, 핸드오프 스토어
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  computeWorkspaceKey, defaultDataDir, ensureDir, isIsolatedHandoffEnv, isSymlink, legacyHandoffSearchRoots,
  readJsonSafe, resolveGitRootFast, resolveSharedHandoffBaseDir, sha256, withFileLock, writeJsonAtomic,
} from "../core/io.mjs";
export { computeWorkspaceKey };
import { createCanaryState, transitionCanary } from "../core/guard.mjs";
import {
  computeEffectiveContextTokens, computeUncachedInputTokens,
  DEFAULT_CONFIG, HANDOFF_COPY, isReservedName, MARKERS,
} from "./constants.mjs";
import { readGitLedger, scanFirstContextTokens } from "./fact-ledger.mjs";
const MAX_DIRTY_FILES_RECORDED = 200; // P2-8: 대량 미추적 파일 시 256KB 읽기 한도 초과 방지
const AUTO_CKPT_NAME = "auto-checkpoint.json";
const MAX_SNAPSHOTS = 20;
function safeSessionFile(conversationId, dataDir) {
  const dir = join(resolve(dataDir || defaultDataDir()), "sessions");
  ensureDir(dir);
  const key = sha256(String(conversationId || "default")).slice(0, 24);
  return { dir, file: join(dir, `${key}.json`), lock: join(dir, `.${key}.lock`) };
}
function workspaceHandoffDir(cwd, gitRoot, dataDir = null, create = true) {
  const wk = computeWorkspaceKey(cwd, gitRoot), handoffsRoot = resolveSharedHandoffBaseDir(dataDir);
  const base = dataDir ? resolve(dataDir) : join(handoffsRoot, ".."), dir = join(handoffsRoot, wk), lock = join(dir, "latest.json.lock");
  if (isSymlink(base) || isSymlink(handoffsRoot) || isSymlink(dir)) return { wk, dir, lock, unsafeSymlink: true };
  if (create) {
    ensureDir(base); if (isSymlink(base)) return { wk, dir, lock, unsafeSymlink: true };
    ensureDir(handoffsRoot); if (isSymlink(handoffsRoot)) return { wk, dir, lock, unsafeSymlink: true };
    ensureDir(dir); if (isSymlink(dir)) return { wk, dir, lock, unsafeSymlink: true };
  }
  return { wk, dir, lock, unsafeSymlink: false };
}
function candidateHandoffDirs(wk, primaryDir, dataDir = null) {
  const roots = [join(primaryDir, ".."), ...(isIsolatedHandoffEnv(dataDir) ? [] : legacyHandoffSearchRoots())], out = [];
  for (const r of roots) {
    if (isSymlink(r)) continue;
    for (const key of [wk, wk.slice(0, 12)]) {
      const d = join(r, key);
      if (!out.includes(d) && existsSync(d) && !isSymlink(d)) out.push(d);
    }
  }
  return out;
}
const detectProducerHost = (host) => host || process.env.HSTACK_HOST || (process.env.CLAUDE_PLUGIN_ROOT ? "claude" : "antigravity");
export function readSessionState(conversationId, dataDir = defaultDataDir()) {
  if (!conversationId) return null;
  const { file } = safeSessionFile(conversationId, dataDir);
  return readJsonSafe(file, null);
}
export function updateSessionState(conversationId, updater, dataDir = defaultDataDir()) {
  if (!conversationId) return null;
  const { file, lock } = safeSessionFile(conversationId, dataDir);
  return withFileLock(lock, () => {
    const prev = readJsonSafe(file, {
      conversationId, createdAt: new Date().toISOString(),
      effectiveContextTokens: 0, baselineContextTokens: null, dynamicContextTokens: 0,
      uncachedInputTokens: 0, pollutionAlert: false, pollutionReason: [],
      autoHandoffTurns: {}, forcedDelegationCount: 0, shellTree: [],
      languageCanary: createCanaryState(), canaryHandoff: null,
      thrashingHistory: [], lastThrashingStepIndex: null,
    });
    const next = updater({ ...prev }) ?? prev;
    next.updatedAt = new Date().toISOString();
    writeJsonAtomic(file, next);
    return next;
  });
}
// 단일 스냅샷 토큰 회계: 객체 인자({ conversationId, inputTokens, ... })와 위치 인자(id, usage, opts) 모두 지원
export function updateSessionPollutionState(arg1, usageArg, optsArg = {}) {
  let conversationId, usage, opts;
  if (arg1 && typeof arg1 === "object") {
    conversationId = arg1.conversationId;
    usage = arg1.usage ?? {
      input_tokens: arg1.inputTokens ?? arg1.input_tokens ?? 0,
      cache_creation_tokens: arg1.cacheCreationTokens ?? arg1.cache_creation_tokens ?? arg1.cache_creation_input_tokens ?? 0,
      cache_read_tokens: arg1.cacheReadTokens ?? arg1.cache_read_tokens ?? arg1.cache_read_input_tokens ?? 0,
    };
    opts = arg1;
  } else {
    conversationId = arg1; usage = usageArg; opts = optsArg ?? {};
  }
  const dataDir = opts.dataDir ?? defaultDataDir();
  const cfg = { ...DEFAULT_CONFIG, ...(opts.config ?? {}) };
  const effective = computeEffectiveContextTokens(usage);
  const uncached = computeUncachedInputTokens(usage);
  const firstFromTranscript = opts.firstContextTokens
    ?? (opts.transcriptPath ? scanFirstContextTokens(opts.transcriptPath) : null);
  return updateSessionState(conversationId, (prev) => {
    let baseline = prev.baselineContextTokens;
    const prevEff = Number(prev.effectiveContextTokens ?? 0);
    const compacted = Boolean(opts.compacted) || (prevEff > 0 && effective > 0 && effective < prevEff * 0.5);
    if (compacted) {
      baseline = effective;
      prev.autoHandoffTurns = {};
      prev.thrashingHistory = [];
    } else if (baseline === null || baseline === undefined) {
      // P1-3: 첫 관측 시 트랜스크립트의 세션 시작 첫 플래너 토큰이 있으면 그것을 기준선으로 고정
      baseline = (Number.isFinite(firstFromTranscript) && firstFromTranscript > 0)
        ? Math.min(firstFromTranscript, effective || firstFromTranscript)
        : (effective > 0 ? effective : null);
    } else if (Number.isFinite(firstFromTranscript) && firstFromTranscript > 0 && firstFromTranscript < baseline) {
      baseline = firstFromTranscript;
    }
    const dynamic = baseline !== null && effective > 0 ? Math.max(0, effective - baseline) : 0;
    const reasons = [];
    if (effective >= cfg.contextHardLimit) reasons.push(`hard_limit:${effective}>=${cfg.contextHardLimit}`);
    if (dynamic >= cfg.contextDynamicLimit) reasons.push(`dynamic_growth:${dynamic}>=${cfg.contextDynamicLimit}`);
    // P2-10: cacheRead===0 조건 제거, 비캐시 입력 자체가 tokenLimit 이상이면 연속 판정
    if (uncached >= cfg.tokenLimit) reasons.push(`high_uncached:${uncached}>=${cfg.tokenLimit}`);
    if (Number(opts.failedExecutionsInTurn ?? 0) >= 4) reasons.push(`failed_executions:${opts.failedExecutionsInTurn}`);
    prev.effectiveContextTokens = effective;
    prev.baselineContextTokens = baseline;
    prev.dynamicContextTokens = dynamic;
    prev.uncachedInputTokens = uncached;
    prev.pollutionAlert = reasons.length > 0;
    prev.pollutionReason = reasons;
    prev.lastUsage = usage ?? null;
    if (opts.stepIndex !== undefined) prev.lastUsageStepIndex = opts.stepIndex;
    return prev;
  }, dataDir);
}
export function resetSessionContextAfterCompact(conversationId, postTokens = 0, dataDir = defaultDataDir()) {
  const n = Number.isFinite(Number(postTokens)) && Number(postTokens) >= 0 ? Math.floor(Number(postTokens)) : 0;
  return updateSessionState(conversationId, (prev) => Object.assign(prev, {
    effectiveContextTokens: n, baselineContextTokens: n, dynamicContextTokens: 0, uncachedInputTokens: n,
    pollutionAlert: false, pollutionReason: [], autoHandoffTurns: {}, thrashingHistory: [],
  }), dataDir);
}
export function evaluateThrashing(input = {}, config = DEFAULT_CONFIG) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const reasons = [];
  const verifyFails = Number(input.turnVerifyFailures ?? 0);
  const gateDenies = Number(input.gateDenialCount ?? input.gateDenies ?? 0);
  const pollutionAlert = Boolean(input.pollutionAlert);
  const eff = Number(input.effectiveContextTokens ?? 0);
  const dyn = Number(input.dynamicContextTokens ?? 0);
  const highCtx = pollutionAlert || eff >= Math.floor(cfg.contextHardLimit * (cfg.contextWarnRatio ?? 0.7)) || dyn >= cfg.contextDynamicLimit;
  const canaryStatus = input.canaryStatus ?? "healthy";
  if (verifyFails >= 4 || (highCtx && verifyFails >= cfg.thrashingFailureLimit)) reasons.push(`verify_failures:${verifyFails}`);
  if (gateDenies >= cfg.thrashingGateDenyLimit) reasons.push(`gate_denies:${gateDenies}`);
  if (highCtx && (verifyFails >= 1 || gateDenies >= 1)) reasons.push("context_pollution");
  if (canaryStatus === "drifted" || canaryStatus === "handoff_required") reasons.push("language_drift");
  const isThrashing = reasons.length > 0 && (
    verifyFails >= 4 || (highCtx && verifyFails >= cfg.thrashingFailureLimit)
    || gateDenies >= cfg.thrashingGateDenyLimit
    || canaryStatus === "drifted" || canaryStatus === "handoff_required"
  );
  return { isThrashing, reasons, score: reasons.length };
}
export function markAutoHandoffTurn(conversationId, turnKey, reasons = [], dataDir = defaultDataDir()) {
  return updateSessionState(conversationId, (prev) => {
    prev.autoHandoffTurns = prev.autoHandoffTurns && typeof prev.autoHandoffTurns === "object" ? prev.autoHandoffTurns : {};
    prev.autoHandoffTurns[String(turnKey)] = { active: true, reasons, markedAt: new Date().toISOString() };
    return prev;
  }, dataDir);
}
export function isAutoHandoffActiveForTurn(sessionState, turnKey) {
  if (!sessionState?.autoHandoffTurns) return false;
  return Boolean(sessionState.autoHandoffTurns[String(turnKey)]?.active);
}
export function recordShellTree(conversationId, entry, dataDir = defaultDataDir()) {
  if (!conversationId) return null;
  return updateSessionState(conversationId, (prev) => {
    const arr = Array.isArray(prev.shellTree) ? prev.shellTree : [];
    arr.push({ ...entry, at: new Date().toISOString() });
    prev.shellTree = arr.slice(-50);
    return prev;
  }, dataDir);
}
// 200건 캡핑 기계 증거 + 자동 체크포인트 저장/읽기 (P2-7, P2-8, P2-11)
export function buildMachineEvidence({ cwd, gitLedger = null, ledger = null, sessionState = null } = {}) {
  const git = gitLedger ?? readGitLedger(cwd || process.cwd()), allDirty = Array.isArray(git.allDirtyFiles) ? git.allDirtyFiles : [];
  return {
    gitRoot: git.gitRoot, branch: git.branch || "", head: git.head || "",
    dirtyFiles: allDirty.slice(0, MAX_DIRTY_FILES_RECORDED), dirtyFileTotalCount: allDirty.length, dirtyFilesTruncated: allDirty.length > MAX_DIRTY_FILES_RECORDED,
    diffStatLines: git.diffStatLines ?? 0, modifiedFiles: (ledger?.modifiedFiles ?? []).slice(0, MAX_DIRTY_FILES_RECORDED),
    inspectedFiles: (ledger?.inspectedFiles ?? []).slice(0, MAX_DIRTY_FILES_RECORDED), verificationCommands: (ledger?.verificationCommands ?? []).slice(-20),
    effectiveContextTokens: sessionState?.effectiveContextTokens ?? ledger?.latestEffectiveContextTokens ?? 0, dynamicContextTokens: sessionState?.dynamicContextTokens ?? 0,
  };
}
export function saveAutoCheckpoint({
  cwd, gitRoot = null, gitLedger = null, ledger = null, sessionState = null,
  objective = "", verifiedFacts = [], remainingTasks = [], openRisks = [],
  conversationId = "", host = "", dataDir = null,
} = {}) {
  try {
    const git = gitLedger ?? readGitLedger(cwd || process.cwd());
    const resolvedRoot = gitRoot || git.gitRoot || resolve(cwd || process.cwd());
    const { wk, dir, lock, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, true);
    if (unsafeSymlink) return null;
    const file = join(dir, AUTO_CKPT_NAME);
    if (isSymlink(file) || isSymlink(lock)) return null;
    const evidence = buildMachineEvidence({ cwd: resolvedRoot, gitLedger: git, ledger, sessionState });
    const record = {
      schemaVersion: 2, snapshotId: "auto-checkpoint", auto: true, workspaceKey: wk, conversationId,
      producerHost: detectProducerHost(host), savedAt: new Date().toISOString(),
      objective: String(objective || ledger?.lastUserPrompt || "현재 작업 이어받기").slice(0, 500),
      verifiedFacts: (Array.isArray(verifiedFacts) ? verifiedFacts : []).slice(0, 30).map((s) => String(s).slice(0, 300)),
      remainingTasks: (Array.isArray(remainingTasks) ? remainingTasks : ["격리 작업자(hstack-worker)에게 현재 수정과 검증을 위임해 완료한다."]).slice(0, 30).map((s) => String(s).slice(0, 300)),
      openRisks: (Array.isArray(openRisks) ? openRisks : []).slice(0, 20).map((s) => String(s).slice(0, 300)),
      machineEvidence: evidence,
    };
    withFileLock(lock, () => writeJsonAtomic(file, record));
    return record;
  } catch { return null; }
}
export function readAutoCheckpoint({ cwd, gitRoot = null, dataDir = null } = {}) {
  try {
    const resolvedRoot = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
    const { wk, dir, lock, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, false);
    if (unsafeSymlink || isSymlink(lock)) return null;
    for (const candDir of candidateHandoffDirs(wk, dir, dataDir)) {
      const file = join(candDir, AUTO_CKPT_NAME);
      if (!existsSync(file) || isSymlink(file)) continue;
      const rec = readJsonSafe(file, null);
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
      if (rec.workspaceKey && rec.workspaceKey !== wk && rec.workspaceKey !== wk.slice(0, 12)) continue;
      return rec;
    }
    return null;
  } catch { return null; }
}
export function formatAutoCheckpointSummary(rec) {
  if (!rec || typeof rec !== "object") return "";
  const ev = rec.machineEvidence && typeof rec.machineEvidence === "object" ? rec.machineEvidence : {};
  const br = typeof ev.branch === "string" && ev.branch ? `브랜치 ${ev.branch}${ev.head ? `@${ev.head}` : ""}` : "";
  const dirtyCnt = Number.isFinite(Number(ev.dirtyFileTotalCount)) ? Number(ev.dirtyFileTotalCount)
    : (Array.isArray(ev.dirtyFiles) ? ev.dirtyFiles.length : 0);
  return [br, dirtyCnt ? `변경 ${dirtyCnt}건` : ""].filter(Boolean).join(", ");
}
// 명시적 핸드오프 스냅샷 저장/불러오기/목록/핀/정리 (P2-11: "새 세션" 전가 문구 0건)
function snapshotFile(dir, id) {
  if (isReservedName(id) || !/^[a-zA-Z0-9._-]{1,80}$/.test(id)) throw new Error(`잘못된 스냅샷 ID: ${id}`);
  return join(dir, id.endsWith(".json") ? id : `${id}.json`);
}
export function saveHandoffSnapshot({
  cwd, gitRoot = null, gitLedger = null, ledger = null, sessionState = null,
  objective = "", verifiedFacts = [], remainingTasks = [], failedApproaches = [], openRisks = [],
  pinOwner = "", host = "", dataDir = null,
} = {}) {
  const git = gitLedger ?? readGitLedger(cwd || process.cwd());
  const resolvedRoot = gitRoot || git.gitRoot || resolve(cwd || process.cwd());
  const { wk, dir, lock, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, true);
  if (unsafeSymlink || isSymlink(lock)) return { ok: false, error: "symlink_refused" };
  const snapshotId = `hs-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const evidence = buildMachineEvidence({ cwd: resolvedRoot, gitLedger: git, ledger, sessionState });
  const record = {
    schemaVersion: 2, snapshotId, workspaceKey: wk, producerHost: detectProducerHost(host), savedAt: new Date().toISOString(),
    pinned: Boolean(pinOwner), pinOwner: pinOwner || null,
    objective: String(objective || "작업 인수인계").slice(0, 600),
    verifiedFacts: (verifiedFacts ?? []).slice(0, 40),
    remainingTasks: (remainingTasks ?? []).slice(0, 40),
    failedApproaches: (failedApproaches ?? []).slice(0, 20),
    openRisks: (openRisks ?? []).slice(0, 20),
    machineEvidence: evidence,
  };
  withFileLock(lock, () => {
    writeJsonAtomic(snapshotFile(dir, snapshotId), record);
    writeJsonAtomic(join(dir, "latest.json"), record);
    const files = readdirSync(dir).filter((f) => f !== AUTO_CKPT_NAME && f !== "latest.json" && f.endsWith(".json")).sort();
    while (files.length > MAX_SNAPSHOTS) {
      const oldest = files.shift();
      const rec = readJsonSafe(join(dir, oldest), null);
      if (rec && !rec.pinned) try { unlinkSync(join(dir, oldest)); } catch {}
    }
  });
  return { ok: true, snapshotId, record, message: HANDOFF_COPY.saved(snapshotId) };
}
export function listHandoffSnapshots({ cwd, gitRoot = null, dataDir = null, pinnedOnly = false } = {}) {
  const resolvedRoot = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
  const { wk, dir, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, false);
  if (unsafeSymlink) return { ok: true, snapshots: [] };
  const seen = new Set(), items = [];
  for (const candDir of candidateHandoffDirs(wk, dir, dataDir)) {
    for (const name of readdirSync(candDir)) {
      if (!name.endsWith(".json") || name === "latest.json") continue;
      const fp = join(candDir, name);
      if (isSymlink(fp)) continue;
      const rec = readJsonSafe(fp, null);
      if (!rec || typeof rec !== "object") continue;
      if (pinnedOnly && !rec.pinned) continue;
      const id = rec.snapshotId ?? name.replace(/\.json$/, "");
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        snapshotId: id, savedAt: rec.savedAt ?? "", objective: rec.objective ?? "",
        pinned: Boolean(rec.pinned), pinOwner: rec.pinOwner ?? null, auto: Boolean(rec.auto),
        ...(rec.producerHost ? { producerHost: rec.producerHost } : {}),
      });
    }
  }
  items.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
  return { ok: true, snapshots: items };
}
export function loadHandoffSnapshot({ cwd, gitRoot = null, snapshotId = "", gitLedger = null, dataDir = null } = {}) {
  const resolvedRoot = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
  const { wk, dir, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, false);
  const dirs = unsafeSymlink ? [] : candidateHandoffDirs(wk, dir, dataDir);
  if (dirs.length === 0) return { ok: false, error: "저장된 인수인계 스냅샷이 없습니다." };
  let targetId = snapshotId;
  if (!targetId) {
    const listed = listHandoffSnapshots({ cwd: resolvedRoot, gitRoot: resolvedRoot, dataDir });
    targetId = (listed.snapshots.find((s) => !s.auto) ?? listed.snapshots[0])?.snapshotId ?? "";
  }
  if (!targetId) return { ok: false, error: "저장된 인수인계 스냅샷이 없습니다." };
  let rec = null;
  for (const candDir of dirs) {
    let file;
    try { file = snapshotFile(candDir, targetId); } catch (e) { return { ok: false, error: e.message }; }
    if (!existsSync(file) || isSymlink(file)) continue;
    rec = readJsonSafe(file, null);
    if (rec && typeof rec === "object" && !Array.isArray(rec)) break;
  }
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return { ok: false, error: `스냅샷을 읽을 수 없습니다: ${targetId}` };
  const git = gitLedger ?? readGitLedger(resolvedRoot), ev = rec.machineEvidence && typeof rec.machineEvidence === "object" ? rec.machineEvidence : {};
  const arrOf = (v) => (Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined).map(String) : []);
  const dirtyFiles = arrOf(ev.dirtyFiles), curDirty = arrOf(git.allDirtyFiles), failed = arrOf(rec.failedApproaches);
  const evBranch = ev.branch || ev.gitBranch || "", evHead = ev.head || ev.gitHead || "";
  const headDrift = Boolean(evHead && git.head && evHead !== git.head);
  const treeDrift = headDrift || curDirty.length !== dirtyFiles.length || curDirty.some((f) => !dirtyFiles.includes(f));
  const lines = [
    `[팩트 증류 인수인계서] (${rec.snapshotId || targetId}) (${rec.savedAt || ""})${rec.producerHost ? ` [${rec.producerHost}]` : ""}`,
    `목표: ${String(rec.objective ?? "")}`,
    `브랜치/HEAD: ${evBranch || "-"}@${evHead || "-"}${headDrift ? ` (현재 HEAD ${git.head}로 변경됨)` : ""}`,
    ...(treeDrift ? [`[작업 트리 변동 감지] 저장 시점과 현재 작업 트리(HEAD/변경 파일 ${curDirty.length}건)가 달라졌습니다.`] : []),
    `변경 파일(${Number.isFinite(Number(ev.dirtyFileTotalCount)) ? ev.dirtyFileTotalCount : dirtyFiles.length}건): ${dirtyFiles.slice(0, 15).join(", ") || "없음"}`,
    `검증된 팩트:\n${arrOf(rec.verifiedFacts).map((x) => `- ${x}`).join("\n") || "- 없음"}`,
    ...(failed.length ? [`실패한 접근:\n${failed.map((x) => `- ${x}`).join("\n")}`] : []),
    `남은 작업:\n${arrOf(rec.remainingTasks).map((x) => `- ${x}`).join("\n") || "- 격리 작업자(hstack-worker)로 남은 작업을 이어서 완료하세요."}`,
    `미해소 위험:\n${arrOf(rec.openRisks).map((x) => `- ${x}`).join("\n") || "- 없음"}`,
  ];
  return { ok: true, snapshotId: rec.snapshotId ?? targetId, record: rec, headDrift, treeDrift, formattedText: lines.join("\n") };
}
export function setHandoffPin({ cwd, gitRoot = null, snapshotId, pinned, pinOwner = "", dataDir = null } = {}) {
  const resolvedRoot = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
  const { dir, lock, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, false);
  if (unsafeSymlink || isSymlink(lock) || !existsSync(dir)) return { ok: false, error: "안전하지 않거나 존재하지 않는 핸드오프 디렉터리입니다." };
  if (!snapshotId) return { ok: false, error: "snapshot_id가 필요합니다." };
  return withFileLock(lock, () => {
    let file;
    try { file = snapshotFile(dir, snapshotId); } catch (e) { return { ok: false, error: e.message }; }
    const rec = readJsonSafe(file, null);
    if (!rec) return { ok: false, error: `스냅샷을 찾을 수 없습니다: ${snapshotId}` };
    rec.pinned = Boolean(pinned);
    rec.pinOwner = pinned ? (pinOwner || "user") : null;
    writeJsonAtomic(file, rec);
    return { ok: true, snapshotId, pinned: rec.pinned, pinOwner: rec.pinOwner };
  });
}
export function clearHandoffSnapshots({ cwd, gitRoot = null, dataDir = null } = {}) {
  const resolvedRoot = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
  const { dir, lock, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, false);
  if (unsafeSymlink || isSymlink(lock) || !existsSync(dir)) return { ok: true, removed: 0 };
  let removed = 0;
  withFileLock(lock, () => {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json") || name === AUTO_CKPT_NAME) continue;
      const p = join(dir, name);
      if (isSymlink(p)) continue;
      const rec = readJsonSafe(p, null);
      if (rec && !rec.pinned) { try { rmSync(p, { force: true }); removed++; } catch {} }
    }
  });
  return { ok: true, removed };
}
export function recordLanguageCanaryTurn({ conversationId, cwd, dataDir = defaultDataDir(), user, reply, request = "", ledger = null } = {}) {
  if (!conversationId) return null;
  let savedSnapshotId = null;
  let nextStatus = "healthy";
  const state = updateSessionState(conversationId, (prev) => {
    const replyText = String(reply?.content ?? "");
    const drift = replyText.length > 20 && !/[가-힣]/.test(replyText) && /[A-Za-z]{4,}/.test(replyText);
    const tr = transitionCanary(prev.languageCanary, { applicable: true, drift });
    const nextCanary = tr?.state ?? tr;
    prev.languageCanary = nextCanary;
    nextStatus = nextCanary?.status ?? "healthy";
    if ((nextStatus === "handoff_required" || nextStatus === "drifted") && !prev.canaryHandoff?.snapshotId) {
      const saved = saveHandoffSnapshot({
        cwd, dataDir, ledger, sessionState: prev,
        objective: "언어 이탈 감지에 따른 작업 상태 자동 보존",
        verifiedFacts: ["한국어 언어 카나리아가 연속 이탈을 감지해 현재 작업 트리 증거를 보존했습니다."],
        remainingTasks: ["격리 작업자(hstack-worker)로 현재 작업 목표와 미검증 항목을 한국어로 이어받아 완료하세요."],
      });
      savedSnapshotId = saved.snapshotId;
      prev.canaryHandoff = { snapshotId: savedSnapshotId, savedAt: new Date().toISOString() };
    }
    return prev;
  }, dataDir);
  return { state, canary: state?.languageCanary, status: nextStatus, snapshotId: savedSnapshotId, toString: () => nextStatus };
}
