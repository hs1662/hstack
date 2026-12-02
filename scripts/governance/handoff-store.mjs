// 계층 2 거버넌스: 세션 상태, 200건 캡핑 기계 증거, 공유 핸드오프 스토어
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  computeWorkspaceKey, defaultDataDir, ensureDir, isSymlink,
  readJsonSafe, resolveGitRootFast, resolveSharedHandoffBaseDir, sha256, withFileLock, writeJsonAtomic,
} from "../core/io.mjs";
export { computeWorkspaceKey };
import { HANDOFF_COPY, isReservedName } from "./constants.mjs";
import { readGitLedger } from "./fact-ledger.mjs";
const MAX_DIRTY_FILES_RECORDED = 200; // 대량 미추적 파일 시 256KB 읽기 한도 초과 방지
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
function candidateHandoffDirs(primaryDir) {
  return existsSync(primaryDir) && !isSymlink(primaryDir) ? [primaryDir] : [];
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
    });
    const next = updater({ ...prev }) ?? prev;
    next.updatedAt = new Date().toISOString();
    writeJsonAtomic(file, next);
    return next;
  });
}
// 200건 캡핑 기계 증거
export function buildMachineEvidence({ cwd, gitLedger = null, ledger = null } = {}) {
  const git = gitLedger ?? readGitLedger(cwd || process.cwd()), allDirty = Array.isArray(git.allDirtyFiles) ? git.allDirtyFiles : [];
  return {
    gitRoot: git.gitRoot, branch: git.branch || "", head: git.head || "",
    dirtyFiles: allDirty.slice(0, MAX_DIRTY_FILES_RECORDED), dirtyFileTotalCount: allDirty.length, dirtyFilesTruncated: allDirty.length > MAX_DIRTY_FILES_RECORDED,
    diffStatLines: git.diffStatLines ?? 0, modifiedFiles: (ledger?.modifiedFiles ?? []).slice(0, MAX_DIRTY_FILES_RECORDED),
    inspectedFiles: (ledger?.inspectedFiles ?? []).slice(0, MAX_DIRTY_FILES_RECORDED), verificationCommands: (ledger?.verificationCommands ?? []).slice(-20),
  };
}
// 명시적 핸드오프 스냅샷 저장/불러오기/목록/핀/정리 ("새 세션" 전가 문구 0건)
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
  const evidence = buildMachineEvidence({ cwd: resolvedRoot, gitLedger: git, ledger });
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
    const files = readdirSync(dir).filter((f) => f !== "latest.json" && f.endsWith(".json")).sort();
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
  const { dir, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, false);
  if (unsafeSymlink) return { ok: true, snapshots: [] };
  const seen = new Set(), items = [];
  for (const candDir of candidateHandoffDirs(dir)) {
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
  const { dir, unsafeSymlink } = workspaceHandoffDir(cwd || resolvedRoot, resolvedRoot, dataDir, false);
  const dirs = unsafeSymlink ? [] : candidateHandoffDirs(dir);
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
  const evBranch = ev.branch || "", evHead = ev.head || "";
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
      if (!name.endsWith(".json")) continue;
      const p = join(dir, name);
      if (isSymlink(p)) continue;
      const rec = readJsonSafe(p, null);
      if (rec && !rec.pinned) { try { rmSync(p, { force: true }); removed++; } catch {} }
    }
  });
  return { ok: true, removed };
}
