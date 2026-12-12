// 계층 2 거버넌스: 세션 상태 및 핀 보존·드리프트 감지 공유 핸드오프 스토어
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { computeWorkspaceKey, defaultDataDir, ensureDir, isSymlink, readJsonSafe, resolveGitRootFast, resolveSharedHandoffBaseDir, sha256, withFileLock, writeJsonAtomic } from "../core/io.mjs";
import { HANDOFF_COPY, isReservedName } from "./constants.mjs";
import { readGitLedger } from "./fact-ledger.mjs";
export { computeWorkspaceKey };

const MAX_SNAPS = 20;
const sessionLoc = (cid, d) => { const dir = ensureDir(join(resolve(d || defaultDataDir()), "sessions")), k = sha256(String(cid || "default")).slice(0, 24); return { file: join(dir, `${k}.json`), lock: join(dir, `.${k}.lock`) }; };
function wsHandoffDir(cwd, gitRoot, dataDir = null, create = true) {
  const wk = computeWorkspaceKey(cwd, gitRoot), root = resolveSharedHandoffBaseDir(dataDir), dir = join(root, wk), lock = join(dir, "latest.json.lock");
  if (isSymlink(root) || isSymlink(dir)) return { wk, dir, lock, unsafe: true };
  if (create) { ensureDir(root); ensureDir(dir); if (isSymlink(dir)) return { wk, dir, lock, unsafe: true }; }
  return { wk, dir, lock, unsafe: false };
}
function snapFile(dir, id) {
  if (isReservedName(id) || id === "latest" || id === "latest.json" || !/^[a-zA-Z0-9._-]{1,80}$/.test(id)) throw new Error(`잘못된 스냅샷 ID: ${id}`);
  return join(dir, id.endsWith(".json") ? id : `${id}.json`);
}
export function updateSessionState(cid, updater, dataDir = defaultDataDir()) {
  if (!cid) return null;
  const { file, lock } = sessionLoc(cid, dataDir);
  return withFileLock(lock, () => {
    const prev = readJsonSafe(file, { conversationId: cid, createdAt: new Date().toISOString() });
    const next = updater({ ...prev }) ?? prev;
    next.updatedAt = new Date().toISOString();
    writeJsonAtomic(file, next);
    return next;
  });
}
export function resetSessionFieldIfPresent(cid, field, val, dataDir = defaultDataDir()) {
  if (!cid) return;
  const { file, lock } = sessionLoc(cid, dataDir);
  if (!existsSync(file) || isSymlink(file)) return;
  withFileLock(lock, () => { const prev = readJsonSafe(file, null); if (prev && prev[field] !== val) writeJsonAtomic(file, { ...prev, [field]: val, updatedAt: new Date().toISOString() }); });
}
export function saveHandoffSnapshot({ cwd, gitRoot = null, gitLedger = null, ledger = null, objective = "", verifiedFacts = [], remainingTasks = [], failedApproaches = [], openRisks = [], pinOwner = "", host = "", dataDir = null, auto = false, relayDepth = 0 } = {}) {
  const git = gitLedger ?? readGitLedger(cwd || process.cwd()), root = gitRoot || git.gitRoot || resolve(cwd || process.cwd());
  const { wk, dir, lock, unsafe } = wsHandoffDir(cwd || root, root, dataDir, true);
  if (unsafe || isSymlink(lock)) return { ok: false, error: "symlink_refused" };
  const snapshotId = `hs-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const allDirty = Array.isArray(git.allDirtyFiles) ? git.allDirtyFiles : [];
  const objText = Array.from(typeof String(objective || "작업 인수인계").toWellFormed === "function" ? String(objective || "작업 인수인계").toWellFormed() : String(objective || "작업 인수인계")).slice(0, 600).join("");
  const record = {
    schemaVersion: 2, snapshotId, workspaceKey: wk, producerHost: host || process.env.HSTACK_HOST || (process.env.CLAUDE_PLUGIN_ROOT ? "claude" : "antigravity"),
    savedAt: new Date().toISOString(), pinned: Boolean(pinOwner), pinOwner: pinOwner || null, auto: Boolean(auto),
    relayDepth: Math.max(0, Math.floor(Number(relayDepth) || 0)), objective: objText,
    verifiedFacts: (verifiedFacts ?? []).slice(0, 40), remainingTasks: (remainingTasks ?? []).slice(0, 40),
    failedApproaches: (failedApproaches ?? []).slice(0, 20), openRisks: (openRisks ?? []).slice(0, 20),
    machineEvidence: { gitRoot: git.gitRoot, branch: git.branch || "", head: git.head || "", dirtyFiles: allDirty.slice(0, 200), dirtyFileTotalCount: allDirty.length, dirtyFilesTruncated: allDirty.length > 200, diffStatLines: git.diffStatLines ?? 0, modifiedFiles: (ledger?.modifiedFiles ?? []).slice(0, 200), inspectedFiles: (ledger?.inspectedFiles ?? []).slice(0, 200), verificationCommands: (ledger?.verificationCommands ?? []).slice(-20) },
  };
  withFileLock(lock, () => {
    writeJsonAtomic(snapFile(dir, snapshotId), record);
    const latestFile = join(dir, "latest.json"), prevLatest = readJsonSafe(latestFile, null);
    if (!record.auto || !prevLatest || prevLatest.auto) writeJsonAtomic(latestFile, record);
    const unpinned = readdirSync(dir).filter((n) => n.endsWith(".json") && n !== "latest.json" && n !== `${snapshotId}.json`).map((n) => ({ n, r: readJsonSafe(join(dir, n), null) })).filter((x) => x.r && !x.r.pinned).sort((a, b) => String(a.r.savedAt ?? "").localeCompare(String(b.r.savedAt ?? "")));
    const maxOld = record.pinned ? MAX_SNAPS : MAX_SNAPS - 1;
    while (unpinned.length > maxOld) { try { unlinkSync(join(dir, unpinned.shift().n)); } catch {} }
  });
  return { ok: true, snapshotId, record, message: HANDOFF_COPY.saved(snapshotId) };
}
export function listHandoffSnapshots({ cwd, gitRoot = null, dataDir = null, pinnedOnly = false } = {}) {
  const root = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
  const { dir, unsafe } = wsHandoffDir(cwd || root, root, dataDir, false);
  if (unsafe || !existsSync(dir)) return { ok: true, snapshots: [] };
  const items = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") || name === "latest.json") continue;
    const rec = readJsonSafe(join(dir, name), null);
    if (!rec || (pinnedOnly && !rec.pinned)) continue;
    items.push({ snapshotId: rec.snapshotId ?? name.slice(0, -5), savedAt: rec.savedAt ?? "", objective: rec.objective ?? "", pinned: Boolean(rec.pinned), pinOwner: rec.pinOwner ?? null, auto: Boolean(rec.auto), relayDepth: Number(rec.relayDepth) || 0, ...(rec.producerHost ? { producerHost: rec.producerHost } : {}) });
  }
  return { ok: true, snapshots: items.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt))) };
}
export function loadHandoffSnapshot({ cwd, gitRoot = null, snapshotId = "", gitLedger = null, dataDir = null } = {}) {
  const root = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
  const { dir, unsafe } = wsHandoffDir(cwd || root, root, dataDir, false);
  if (unsafe || !existsSync(dir)) return { ok: false, error: "저장된 인수인계 스냅샷이 없습니다." };
  let tid = snapshotId;
  if (!tid) { const l = listHandoffSnapshots({ cwd: root, gitRoot: root, dataDir }).snapshots; tid = (l.find((s) => !s.auto) ?? l[0])?.snapshotId ?? ""; }
  if (!tid) return { ok: false, error: "저장된 인수인계 스냅샷이 없습니다." };
  let file; try { file = snapFile(dir, tid); } catch (e) { return { ok: false, error: e.message }; }
  const rec = readJsonSafe(file, null);
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return { ok: false, error: `스냅샷을 읽을 수 없습니다: ${tid}` };
  const git = gitLedger ?? readGitLedger(root), ev = rec.machineEvidence ?? {}, dirty = ev.dirtyFiles ?? [], curDirty = git.allDirtyFiles ?? [];
  const headDrift = Boolean(ev.head) !== Boolean(git.head) || Boolean(ev.head && git.head && ev.head !== git.head);
  const treeDrift = headDrift || curDirty.length !== (ev.dirtyFilesTruncated ? Number(ev.dirtyFileTotalCount) : dirty.length) || curDirty.some((f) => !dirty.includes(f));
  const lines = [
    `[팩트 증류 인수인계서] (${rec.snapshotId || tid}) (${rec.savedAt || ""})${rec.producerHost ? ` [${rec.producerHost}]` : ""}`,
    `목표: ${rec.objective ?? ""}`,
    `브랜치/HEAD: ${ev.branch || "-"}@${ev.head || "-"}${headDrift ? ` (현재 HEAD ${git.head}로 변경됨)` : ""}`,
    ...(treeDrift ? [`[작업 트리 변동 감지] 현재 변경 파일 ${curDirty.length}건`] : []),
    `변경 파일(${ev.dirtyFileTotalCount ?? dirty.length}건): ${dirty.slice(0, 15).join(", ") || "없음"}`,
    `검증된 팩트:\n${(rec.verifiedFacts ?? []).map((x) => `- ${x}`).join("\n") || "- 없음"}`,
    `남은 작업:\n${(rec.remainingTasks ?? []).map((x) => `- ${x}`).join("\n") || "- 없음"}`,
    `미해소 위험:\n${(rec.openRisks ?? []).map((x) => `- ${x}`).join("\n") || "- 없음"}`,
  ];
  return { ok: true, snapshotId: rec.snapshotId ?? tid, record: rec, headDrift, treeDrift, formattedText: lines.join("\n") };
}
export function setHandoffPin({ cwd, gitRoot = null, snapshotId, pinned, pinOwner = "", dataDir = null } = {}) {
  const root = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
  const { dir, lock, unsafe } = wsHandoffDir(cwd || root, root, dataDir, false);
  if (unsafe || !existsSync(dir) || !snapshotId) return { ok: false, error: "유효하지 않은 핸드오프 경로 또는 snapshot_id입니다." };
  return withFileLock(lock, () => {
    let file; try { file = snapFile(dir, snapshotId); } catch (e) { return { ok: false, error: e.message }; }
    const rec = readJsonSafe(file, null);
    if (!rec) return { ok: false, error: `스냅샷을 찾을 수 없습니다: ${snapshotId}` };
    rec.pinned = Boolean(pinned); rec.pinOwner = pinned ? (pinOwner || "user") : null;
    writeJsonAtomic(file, rec);
    const lf = join(dir, "latest.json"), lr = readJsonSafe(lf, null);
    if (lr && lr.snapshotId === (rec.snapshotId ?? snapshotId)) writeJsonAtomic(lf, { ...lr, pinned: rec.pinned, pinOwner: rec.pinOwner });
    return { ok: true, snapshotId, pinned: rec.pinned, pinOwner: rec.pinOwner };
  });
}
export function clearHandoffSnapshots({ cwd, gitRoot = null, dataDir = null } = {}) {
  const root = gitRoot || resolveGitRootFast(cwd || process.cwd()) || resolve(cwd || process.cwd());
  const { dir, lock, unsafe } = wsHandoffDir(cwd || root, root, dataDir, false);
  if (unsafe || !existsSync(dir)) return { ok: true, removed: 0 };
  let removed = 0;
  withFileLock(lock, () => {
    const pinned = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const p = join(dir, name), rec = readJsonSafe(p, null);
      if (rec && !rec.pinned) { try { rmSync(p, { force: true }); removed++; } catch {} }
      else if (rec && rec.pinned && name !== "latest.json") pinned.push(rec);
    }
    const lf = join(dir, "latest.json");
    if (!existsSync(lf) && !isSymlink(lf) && pinned.length > 0) {
      pinned.sort((a, b) => String(b.savedAt ?? "").localeCompare(String(a.savedAt ?? "")));
      writeJsonAtomic(lf, pinned[0]);
    }
  });
  return { ok: true, removed };
}
