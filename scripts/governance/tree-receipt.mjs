// 계층 2 거버넌스: 무오염 작업 트리 지문(git write-tree), 턴 기준선, 무시 파일 스냅샷, 검증 시점 트리, 영수증, 경량 안전 GC
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanGitEnv, defaultDataDir, ensureDir, hasUnsafePathSymlink, isSymlink, MAX_JSON_BYTES,
  openNoFollowRead, readJsonSafe, readProcessStartTicks, resolveGitRootFast, resolveSharedStoreBaseDir, sha256, withFileLock, writeJsonAtomic,
} from "../core/io.mjs";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNTIME_HASH_MODULES = ["scripts/mcp/server.mjs", "scripts/governance/decide-gate.mjs", "scripts/governance/tree-receipt.mjs", "scripts/governance/native-harness.mjs", "scripts/governance/fact-ledger.mjs", "scripts/governance/handoff-store.mjs", "scripts/governance/constants.mjs", "scripts/core/io.mjs", "scripts/host/host.mjs"];
export const FINGERPRINT_BUDGET_MS = 2000;
const TREE_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const isValidTreeOid = (v) => typeof v === "string" && TREE_OID_RE.test(v);
export const computeRuntimeCodeHash = (root = PLUGIN_ROOT) => sha256(RUNTIME_HASH_MODULES.map((r) => `${r}:${sha256(openNoFollowRead(join(root, r), 2e6) ?? "M")}`).join("\n")).slice(0, 16);

const canon = (p) => { try { return realpathSync(p); } catch { return p; } };
export function resolveGitTopFast(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  const rc = canon(cwd);
  if (/(?:^|[\\/])\.git(?:[\\/]|$)/.test(rc)) return null;
  const root = resolveGitRootFast(rc);
  return root && (rc === root || rc.startsWith(`${root}/`) || rc.startsWith(`${root}\\`)) ? canon(root) : null;
}
export function resolveGitPathsAndHead(cwd, budgetMs = FINGERPRINT_BUDGET_MS) {
  if (!cwd || !existsSync(cwd) || !resolveGitRootFast(cwd)) return null;
  const r = spawnSync("git", ["rev-parse", "--show-toplevel", "--git-path", "index", "--git-path", "objects", "HEAD"], { cwd, env: cleanGitEnv(), encoding: "utf8", timeout: Math.max(1, budgetMs), stdio: ["ignore", "pipe", "pipe"] });
  const lines = String(r.stdout ?? "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 3 && existsSync(lines[0])) {
    return { top: canon(lines[0]), indexPath: resolve(cwd, lines[1]), objectsPath: resolve(cwd, lines[2]), head: r.status === 0 && isValidTreeOid(lines[3]) ? lines[3] : null };
  }
  const fb = spawnSync("git", ["rev-parse", "--show-toplevel", "--git-path", "index", "--git-path", "objects"], { cwd, env: cleanGitEnv(), encoding: "utf8", timeout: Math.max(1, budgetMs), stdio: ["ignore", "pipe", "pipe"] });
  const fl = String(fb.stdout ?? "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return fl.length >= 3 && existsSync(fl[0]) ? { top: canon(fl[0]), indexPath: resolve(cwd, fl[1]), objectsPath: resolve(cwd, fl[2]), head: null } : null;
}
const gitObjEnv = (objectsPath, dataObjDir, tmpIdx = null) => ({
  ...cleanGitEnv(), GIT_OBJECT_DIRECTORY: dataObjDir,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES ? `${objectsPath}${delimiter}${process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES}` : objectsPath,
  GIT_OPTIONAL_LOCKS: "0", ...(tmpIdx ? { GIT_INDEX_FILE: tmpIdx } : {}),
});
const objDir = (dataDir, scopeKey = null) => ensureDir(scopeKey ? join(resolve(dataDir), "git-objects", sha256(scopeKey)) : join(resolve(dataDir), "git-objects"), 0o700);
export const baselinePath = (cid, dataDir = defaultDataDir()) => join(resolve(dataDir), "turn-baselines", `${sha256(cid)}.json`);
export const verifyTreesPath = (cid, dataDir = defaultDataDir()) => join(resolve(dataDir), "verify-trees", `${sha256(cid)}.json`);
export const receiptPath = (oid, dataDir = defaultDataDir()) => join(resolve(dataDir), "tree-receipts", `${oid}.json`);
const baseLock = (cid, d) => join(resolve(d), "turn-baselines", `.${sha256(cid)}.lock`);
const vtLock = (cid, d) => join(resolve(d), "verify-trees", `.${sha256(cid)}.lock`);

export function computeWorktreeFingerprint(cwd, dataDir = defaultDataDir(), opts = {}) {
  const deadline = Date.now() + (opts.budgetMs ?? FINGERPRINT_BUDGET_MS);
  const paths = opts.gitPaths ?? resolveGitPathsAndHead(cwd, deadline - Date.now());
  if (!paths || deadline <= Date.now()) return null;
  let dataObj, ephem = null, tmpIdx;
  try {
    dataObj = opts.ephemeral ? (ephem = mkdtempSync(join(objDir(dataDir), "tmp-"))) : objDir(dataDir, opts.scopeKey ?? null);
    tmpIdx = join(ensureDir(join(resolve(dataDir), "tmp-index"), 0o700), `idx-${process.pid}-${randomBytes(6).toString("hex")}`);
  } catch { if (ephem) rmSync(ephem, { recursive: true, force: true }); return null; }
  const env = gitObjEnv(paths.objectsPath, dataObj, tmpIdx);
  const step = (args, input = undefined) => execFileSync("git", args, { cwd: paths.top, env, encoding: "utf8", timeout: Math.max(1, deadline - Date.now()), maxBuffer: 8 * 1024 * 1024, ...(input !== undefined ? { input } : {}), stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
  const prepIdx = () => {
    try { rmSync(tmpIdx, { force: true }); rmSync(`${tmpIdx}.lock`, { force: true }); } catch {}
    if (existsSync(paths.indexPath) && !isSymlink(paths.indexPath)) {
      const st = statSync(paths.indexPath);
      copyFileSync(paths.indexPath, tmpIdx);
      const sw = [], au = [];
      for (const e of step(["ls-files", "-v", "-z"]).split("\0")) {
        if (e.length < 3) continue;
        if (e[0] === "S" || e[0] === "s") sw.push(e.slice(2));
        if (e[0] >= "a" && e[0] <= "z") au.push(e.slice(2));
      }
      if (sw.length) step(["update-index", "--no-skip-worktree", "-z", "--stdin"], `${sw.join("\0")}\0`);
      if (au.length) step(["update-index", "--no-assume-unchanged", "-z", "--stdin"], `${au.join("\0")}\0`);
      const sec = Math.max(0, Math.floor(st.mtimeMs / 1000));
      utimesSync(tmpIdx, sec, sec);
    }
  };
  try {
    prepIdx();
    try { step(["add", "-A", ":/"]); }
    catch {
      prepIdx();
      const others = step(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter((x) => x.endsWith("/") && x.length > 1).map((x) => x.slice(0, -1));
      if (!others.length) return null;
      step(["add", "-A", "--", ":(top)", ...others.map((p) => `:(top,literal,exclude)${p}`)]);
    }
    const oid = step(["write-tree"]).trim();
    return isValidTreeOid(oid) ? oid : null;
  } catch { return null; }
  finally {
    try { rmSync(tmpIdx, { force: true }); rmSync(`${tmpIdx}.lock`, { force: true }); } catch {}
    if (ephem) try { rmSync(ephem, { recursive: true, force: true }); } catch {}
  }
}
export function filterGitIgnoredFiles(gitTop, relPaths = []) {
  const out = new Set();
  if (!gitTop || !Array.isArray(relPaths) || !relPaths.length || !resolveGitRootFast(gitTop)) return out;
  const uniq = [...new Set(relPaths.filter((p) => typeof p === "string" && p && !p.includes("\0")))];
  const r = spawnSync("git", ["check-ignore", "--stdin", "-z"], { cwd: gitTop, env: cleanGitEnv(), input: `${uniq.join("\0")}\0`, encoding: "utf8", timeout: 1500 });
  if (!r.error && r.status === 0 && r.stdout) for (const s of r.stdout.split("\0")) if (s) out.add(s);
  return out;
}
export function computeIgnoredFileState(absPath) {
  if (!absPath) return "MISSING";
  const body = openNoFollowRead(absPath, 2 * 1024 * 1024);
  if (body !== null) return `SHA256:${sha256(body)}`;
  try { const st = lstatSync(absPath); return (!st.isFile() || st.isSymbolicLink()) ? "NON_FILE" : `STAT:${st.size}:${Math.floor(st.mtimeMs)}`; } catch { return "MISSING"; }
}
export function recordIgnoredWriteBaseline(cid, entries = [], dataDir = defaultDataDir()) {
  const p = baselinePath(cid, dataDir);
  if (!cid || !entries.length || !existsSync(p) || isSymlink(p)) return false;
  try {
    return withFileLock(baseLock(cid, dataDir), () => {
      const raw = readJsonSafe(p, null);
      if (!raw) return false;
      const next = { ...(raw.ignoredSnapshots ?? {}) };
      let changed = false;
      for (const e of entries) {
        if (!e?.absPath || Object.hasOwn(next, e.absPath)) continue;
        next[e.absPath] = { before: computeIgnoredFileState(e.absPath), gitTop: e.gitTop ?? null, relPath: e.relPath ?? e.absPath };
        changed = true;
      }
      if (changed) writeJsonAtomic(p, { ...raw, ignoredSnapshots: next }, 0o600);
      return changed;
    });
  } catch { return false; }
}
export function findUnverifiedIgnoredWrites(baseline, { allowWorkerVerified = false } = {}) {
  const snaps = baseline?.ignoredSnapshots, ver = baseline?.verifiedIgnoredSnapshots ?? {}, wVer = allowWorkerVerified ? (baseline?.workerVerifiedIgnoredSnapshots ?? {}) : {};
  const changedEntries = [], unverified = [];
  if (snaps && typeof snaps === "object") {
    for (const [absPath, entry] of Object.entries(snaps)) {
      const curState = computeIgnoredFileState(absPath);
      if (curState === entry?.before) continue;
      const item = { absPath, gitTop: entry.gitTop ?? null, relPath: entry.relPath ?? absPath, curState };
      changedEntries.push(item);
      if (ver[absPath] !== curState && wVer[absPath] !== curState) unverified.push(item);
    }
  }
  return { changedEntries, unverified };
}
export function markIgnoredWritesVerified(cid, absPaths = [], dataDir = defaultDataDir(), { workerOnly = false } = {}) {
  const p = baselinePath(cid, dataDir), field = workerOnly ? "workerVerifiedIgnoredSnapshots" : "verifiedIgnoredSnapshots";
  if (!cid || !absPaths.length || !existsSync(p) || isSymlink(p)) return false;
  try {
    return withFileLock(baseLock(cid, dataDir), () => {
      const raw = readJsonSafe(p, null);
      if (!raw) return false;
      const next = { ...(raw[field] ?? {}) };
      for (const a of absPaths) if (a) next[a] = computeIgnoredFileState(a);
      writeJsonAtomic(p, { ...raw, [field]: next }, 0o600);
      return true;
    });
  } catch { return false; }
}
function currentBaselineOwnerMeta() {
  const ownerPpid = Number.isSafeInteger(process.ppid) && process.ppid > 1 ? process.ppid : process.pid;
  return { ownerPpid, ownerStartTicks: readProcessStartTicks(ownerPpid), updatedAtMs: Date.now() };
}
function isBaselineOwnerAlive(rec, mtimeMs = 0, now = Date.now(), freshFallbackMs = 5 * 60_000) {
  const pid = Number(rec?.ownerPpid);
  if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
    try { process.kill(pid, 0); } catch (e) { if (e?.code === "ESRCH") return false; }
    if (rec.ownerStartTicks) {
      const cur = readProcessStartTicks(pid);
      if (cur !== null && cur !== String(rec.ownerStartTicks)) return false;
    }
    return true;
  }
  return mtimeMs > 0 && (now - mtimeMs) <= freshFallbackMs;
}
function initBaselineRec(gh, tree, turnKey = null) {
  const vt = isValidTreeOid(tree) ? tree : null;
  return { tree: vt, top: gh?.top ?? null, head: gh?.head ?? null, trees: gh && vt ? { [gh.top]: vt } : {}, heads: gh?.head ? { [gh.top]: gh.head } : {}, failedTrees: gh && !vt ? [gh.top] : [], ignoredSnapshots: {}, verifiedIgnoredSnapshots: {}, workerVerifiedIgnoredSnapshots: {}, turnKey, blocks: 0, lastGateFailure: null, ...currentBaselineOwnerMeta() };
}
export function ensureTurnBaseline(cid, cwd, dataDir = defaultDataDir(), turnKey = null) {
  if (!cid) return false;
  const p = baselinePath(cid, dataDir);
  if (isSymlink(p)) return false;
  try {
    return withFileLock(baseLock(cid, dataDir), () => {
      const meta = resolveGitPathsAndHead(cwd), gh = meta ? { top: meta.top, head: meta.head } : null;
      if (!existsSync(p)) {
        mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
        const tree = meta ? computeWorktreeFingerprint(meta.top, dataDir, { scopeKey: cid, gitPaths: meta }) : null;
        writeFileSync(p, JSON.stringify(initBaselineRec(gh, tree, turnKey)) + "\n", { flag: "wx", mode: 0o600 });
        return true;
      }
      const raw = readJsonSafe(p, null);
      if (!raw || !meta || isValidTreeOid(raw.trees?.[meta.top])) return false;
      const tree = computeWorktreeFingerprint(meta.top, dataDir, { scopeKey: cid, gitPaths: meta });
      const trees = { ...(raw.trees ?? {}) }, heads = { ...(raw.heads ?? {}) }, failed = new Set(raw.failedTrees ?? []);
      if (isValidTreeOid(tree)) { trees[meta.top] = tree; failed.delete(meta.top); } else failed.add(meta.top);
      if (meta.head) heads[meta.top] = meta.head;
      writeJsonAtomic(p, { ...raw, tree: isValidTreeOid(raw.tree) ? raw.tree : tree, top: raw.top ?? meta.top, head: raw.head ?? meta.head, trees, heads, failedTrees: [...failed], ...currentBaselineOwnerMeta() }, 0o600);
      return true;
    });
  } catch { return false; }
}
export function replaceTurnBaseline(cid, cwd, dataDir = defaultDataDir(), { turnKey = null, force = false } = {}) {
  if (!cid) return false;
  const p = baselinePath(cid, dataDir);
  if (isSymlink(p)) return false;
  try {
    return withFileLock(baseLock(cid, dataDir), () => {
      const cur = readTurnBaseline(cid, dataDir);
      if (!force && cur.exists && cur.turnKey !== null && turnKey !== null && cur.turnKey === turnKey) return false;
      try { rmSync(join(resolve(dataDir), "git-objects", sha256(cid)), { recursive: true, force: true }); } catch {}
      try { unlinkSync(verifyTreesPath(cid, dataDir)); } catch {}
      try { rmSync(join(resolve(dataDir), "worker-receipts", sha256(cid)), { recursive: true, force: true }); } catch {}
      const meta = resolveGitPathsAndHead(cwd), tree = meta ? computeWorktreeFingerprint(meta.top, dataDir, { scopeKey: cid, gitPaths: meta }) : null;
      writeJsonAtomic(p, initBaselineRec(meta ? { top: meta.top, head: meta.head } : null, tree, turnKey), 0o600);
      return true;
    });
  } catch { return false; }
}
export function readTurnBaseline(cid, dataDir = defaultDataDir(), cwd = null) {
  const empty = { exists: false, tree: null, top: null, head: null, trees: {}, heads: {}, failedTrees: [], ignoredSnapshots: {}, verifiedIgnoredSnapshots: {}, workerVerifiedIgnoredSnapshots: {}, turnKey: null, blocks: 0, lastGateFailure: null, cwdTop: null, matchedTree: null, matchedHead: null, isGitRepo: false };
  if (!cid) return empty;
  const p = baselinePath(cid, dataDir);
  if (!existsSync(p) || isSymlink(p)) return empty;
  const o = readJsonSafe(p, null);
  if (!o || typeof o !== "object") return empty;
  const trees = { ...(o.trees ?? {}) }, heads = { ...(o.heads ?? {}) }, legacy = isValidTreeOid(o.tree) ? o.tree : null;
  if (legacy && o.top && !trees[o.top]) { trees[o.top] = legacy; if (isValidTreeOid(o.head)) heads[o.top] = o.head; }
  const base = { ...empty, exists: true, tree: legacy, top: o.top ?? null, head: isValidTreeOid(o.head) ? o.head : null, trees, heads, failedTrees: Array.isArray(o.failedTrees) ? o.failedTrees : [], ignoredSnapshots: o.ignoredSnapshots ?? {}, verifiedIgnoredSnapshots: o.verifiedIgnoredSnapshots ?? {}, workerVerifiedIgnoredSnapshots: o.workerVerifiedIgnoredSnapshots ?? {}, turnKey: o.turnKey ?? null, blocks: Math.max(0, Number(o.blocks) || 0), lastGateFailure: o.lastGateFailure ?? null, matchedTree: legacy, matchedHead: isValidTreeOid(o.head) ? o.head : null, isGitRepo: Boolean(o.top || legacy || o.failedTrees?.length) };
  if (!cwd) return base;
  const top = resolveGitTopFast(cwd) ?? resolveGitPathsAndHead(cwd)?.top ?? null;
  if (!top) return { ...base, cwdTop: null, matchedTree: null, matchedHead: null, isGitRepo: false };
  const mt = isValidTreeOid(trees[top]) ? trees[top] : (!Object.keys(trees).length ? legacy : null);
  return { ...base, cwdTop: top, matchedTree: mt, matchedHead: isValidTreeOid(heads[top]) ? heads[top] : (!Object.keys(trees).length ? base.head : null), isGitRepo: true };
}
export function incrementTurnBaselineBlocks(cid, dataDir = defaultDataDir()) {
  try { return withFileLock(baseLock(cid, dataDir), () => { const p = baselinePath(cid, dataDir), r = readJsonSafe(p, null); if (!r) return 0; const n = (Number(r.blocks) || 0) + 1; writeJsonAtomic(p, { ...r, blocks: n }, 0o600); return n; }); } catch { return 0; }
}
export function recordTurnGateOutcome(cid, outcome = {}, dataDir = defaultDataDir()) {
  const p = baselinePath(cid, dataDir);
  if (!cid || !existsSync(p) || isSymlink(p)) return false;
  try {
    return withFileLock(baseLock(cid, dataDir), () => {
      const r = readJsonSafe(p, null);
      if (!r) return false;
      writeJsonAtomic(p, { ...r, lastGateFailure: outcome.passed ? null : { rules: outcome.rules ?? [], summary: String(outcome.summary ?? "").slice(0, 600), serverRuntimeHash: outcome.serverRuntimeHash ?? null, diskRuntimeHash: outcome.diskRuntimeHash ?? null, codeDrifted: Boolean(outcome.codeDrifted) } }, 0o600);
      return true;
    });
  } catch { return false; }
}
export function clearTurnBaseline(cid, dataDir = defaultDataDir()) {
  if (!cid) return;
  try { withFileLock(baseLock(cid, dataDir), () => { try { unlinkSync(baselinePath(cid, dataDir)); } catch {} }); } catch { try { unlinkSync(baselinePath(cid, dataDir)); } catch {} }
  try { rmSync(join(resolve(dataDir), "git-objects", sha256(cid)), { recursive: true, force: true }); } catch {}
  try { unlinkSync(verifyTreesPath(cid, dataDir)); } catch {}
  try { rmSync(join(resolve(dataDir), "worker-receipts", sha256(cid)), { recursive: true, force: true }); } catch {}
}
export function hasConcurrentRepoBaseline(cid, repoTop, dataDir = defaultDataDir(), maxAgeMs = 12 * 3600e3) {
  if (!cid || !repoTop) return false;
  const dir = join(resolve(dataDir), "turn-baselines");
  if (!existsSync(dir) || isSymlink(dir)) return false;
  const selfName = `${sha256(String(cid))}.json`, now = Date.now();
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || e.isSymbolicLink() || !e.name.endsWith(".json") || e.name === selfName) continue;
      const full = join(dir, e.name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile() || (now - st.mtimeMs) > maxAgeMs) continue;
        const rec = readJsonSafe(full, null);
        if (!rec || typeof rec !== "object") continue;
        if (!(rec.top === repoTop || Boolean(rec.trees && Object.hasOwn(rec.trees, repoTop)))) continue;
        if (isBaselineOwnerAlive(rec, st.mtimeMs, now)) return true;
      } catch {}
    }
  } catch {}
  return false;
}
export function recordVerifyTree(cid, itemKey, treeOid, dataDir = defaultDataDir(), cwd = null, opts = {}) {
  if (!cid || !itemKey) return false;
  const p = verifyTreesPath(cid, dataDir);
  if (isSymlink(p)) return false;
  const gitTop = opts?.gitTop || (cwd ? resolveGitTopFast(cwd) : null);
  try {
    return withFileLock(vtLock(cid, dataDir), () => {
      const next = { ...(readJsonSafe(p, {}) ?? {}) }, v = isValidTreeOid(treeOid) ? treeOid : null;
      next[String(itemKey)] = v;
      if (gitTop) next[`${itemKey}::${gitTop}`] = v;
      writeJsonAtomic(p, next, 0o600);
      return true;
    });
  } catch { return false; }
}
export function readVerifyTree(cid, itemKey, dataDir = defaultDataDir(), cwd = null) {
  const map = readJsonSafe(verifyTreesPath(cid, dataDir), null);
  if (!map || typeof map !== "object") return { found: false, tree: null };
  const k = String(itemKey), top = cwd ? resolveGitTopFast(cwd) : null;
  if (top && Object.hasOwn(map, `${k}::${top}`)) return { found: true, tree: isValidTreeOid(map[`${k}::${top}`]) ? map[`${k}::${top}`] : null };
  return Object.hasOwn(map, k) ? { found: true, tree: isValidTreeOid(map[k]) ? map[k] : null } : { found: false, tree: null };
}
export function readLatestVerifyTree(cid, dataDir = defaultDataDir(), cwd = null) {
  const map = readJsonSafe(verifyTreesPath(cid, dataDir), null);
  if (!map || typeof map !== "object") return { found: false, tree: null, hasOtherRepo: false };
  const top = cwd ? resolveGitTopFast(cwd) : null, keys = Object.keys(map);
  if (top) {
    const suf = `::${top}`;
    for (let i = keys.length - 1; i >= 0; i--) if (keys[i].endsWith(suf)) return { found: true, tree: isValidTreeOid(map[keys[i]]) ? map[keys[i]] : null, hasOtherRepo: false };
    if (keys.some((k) => k.includes("::") && !k.endsWith(suf) && isValidTreeOid(map[k]))) return { found: false, tree: null, hasOtherRepo: true };
  }
  for (let i = keys.length - 1; i >= 0; i--) if (!keys[i].includes("::")) return { found: true, tree: isValidTreeOid(map[keys[i]]) ? map[keys[i]] : null, hasOtherRepo: false };
  return { found: false, tree: null, hasOtherRepo: false };
}
export const writeTreeReceiptForOid = (oid, dataDir = defaultDataDir(), diag = {}) => (isValidTreeOid(oid) ? (writeJsonAtomic(receiptPath(oid, dataDir), { tree: oid, _diagnostic: { ...diag, issuedAt: new Date().toISOString() } }, 0o600), oid) : null);
export const hasTreeReceipt = (oid, dataDir = defaultDataDir()) => { if (!isValidTreeOid(oid)) return false; try { const s = lstatSync(receiptPath(oid, dataDir)); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };
export const readTreeReceipt = (oid, dataDir = defaultDataDir()) => (isValidTreeOid(oid) ? readJsonSafe(receiptPath(oid, dataDir), null, MAX_JSON_BYTES) : null);
const workerRecPath = (bk, oid, d) => join(resolve(d), "worker-receipts", sha256(bk), `${oid}.json`);
export const writeWorkerTreeReceiptForOid = (bk, oid, dataDir = defaultDataDir(), diag = {}) => (bk && isValidTreeOid(oid) ? (writeJsonAtomic(workerRecPath(bk, oid, dataDir), { tree: oid, workerOnly: true, _diagnostic: { ...diag, issuedAt: new Date().toISOString() } }, 0o600), oid) : null);
export const hasWorkerTreeReceipt = (bk, oid, dataDir = defaultDataDir()) => { if (!bk || !isValidTreeOid(oid)) return false; try { const s = lstatSync(workerRecPath(bk, oid, dataDir)); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };
export function diffTreesChangedFiles(cwd, baseTree, curTree, dataDir = defaultDataDir(), opts = {}) {
  if (!isValidTreeOid(baseTree) || !isValidTreeOid(curTree)) return null;
  const paths = resolveGitPathsAndHead(cwd);
  if (!paths) return null;
  try { return execFileSync("git", ["diff-tree", "-r", "--name-only", "-z", baseTree, curTree], { cwd: paths.top, env: gitObjEnv(paths.objectsPath, objDir(dataDir, opts.scopeKey ?? null)), encoding: "utf8", timeout: FINGERPRINT_BUDGET_MS }).split("\0").filter(Boolean); } catch { return null; }
}
export function diffStatLinesForTrees(cwd, baseTree, curTree, dataDir = defaultDataDir(), opts = {}) {
  if (!isValidTreeOid(baseTree) || !isValidTreeOid(curTree) || baseTree === curTree) return 0;
  const paths = resolveGitPathsAndHead(cwd);
  if (!paths) return null;
  try { return execFileSync("git", ["diff-tree", "-r", "--numstat", baseTree, curTree], { cwd: paths.top, env: gitObjEnv(paths.objectsPath, objDir(dataDir, opts.scopeKey ?? null)), encoding: "utf8", timeout: FINGERPRINT_BUDGET_MS }).split(/\r?\n/).reduce((t, l) => { const [a, d] = l.split("\t"); return t + (Number(a) || 0) + (Number(d) || 0); }, 0); } catch { return null; }
}
export function diffHeadChangedFiles(cwd, baseHead, curHeadOpt = undefined) {
  if (!isValidTreeOid(baseHead)) return [];
  const meta = curHeadOpt !== undefined ? { top: resolveGitTopFast(cwd), head: curHeadOpt } : resolveGitPathsAndHead(cwd);
  if (!meta?.top || !isValidTreeOid(meta.head) || meta.head === baseHead) return [];
  try { return execFileSync("git", ["diff", "--name-only", "-z", baseHead, meta.head], { cwd: meta.top, env: cleanGitEnv(), encoding: "utf8", timeout: FINGERPRINT_BUDGET_MS }).split("\0").filter(Boolean); } catch { return []; }
}
export function runStorageGc({ dataDir: explicit = null, env = process.env, dryRun = false, now = Date.now(), baselineTtlMs = 48 * 3600e3, orphanGraceMs = 24 * 3600e3, checkpointTtlMs = 72 * 3600e3, activeBaselineKey = null } = {}) {
  const dataDir = explicit ? resolve(explicit) : defaultDataDir(env);
  const reclaimed = { turnBaselines: 0, treeReceipts: 0, ledgerCheckpoints: 0, gitObjects: 0, verifyTrees: 0, workerReceipts: 0, tmpFiles: 0 };
  if (existsSync(dataDir) && !hasUnsafePathSymlink(dataDir)) {
    const protectedShas = new Set(activeBaselineKey ? [sha256(String(activeBaselineKey))] : []);
    const sweep = (sub, ttl, key, isDir = false, skipSet = null) => {
      const dir = join(dataDir, sub);
      if (!existsSync(dir) || isSymlink(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isSymbolicLink() || (isDir ? !e.isDirectory() : !e.isFile())) continue;
        const stem = e.name.replace(/\.json$/, "");
        if (skipSet?.has(stem)) continue;
        const full = join(dir, e.name);
        try { if (now - lstatSync(full).mtimeMs >= ttl) { if (!dryRun) rmSync(full, { recursive: isDir, force: true }); reclaimed[key]++; } } catch {}
      }
    };
    sweep("turn-baselines", baselineTtlMs, "turnBaselines", false, protectedShas);
    const tbDir = join(dataDir, "turn-baselines");
    if (existsSync(tbDir) && !isSymlink(tbDir)) {
      for (const e of readdirSync(tbDir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(".json")) protectedShas.add(e.name.slice(0, -5));
      }
    }
    sweep("tree-receipts", baselineTtlMs, "treeReceipts");
    sweep("ledger-checkpoints", checkpointTtlMs, "ledgerCheckpoints");
    sweep("git-objects", orphanGraceMs, "gitObjects", true, protectedShas);
    sweep("verify-trees", orphanGraceMs, "verifyTrees", false, protectedShas);
    sweep("worker-receipts", orphanGraceMs, "workerReceipts", true, protectedShas);
    sweep("tmp-index", 3600e3, "tmpFiles");
  }
  const handoffsBase = (() => { try { return resolveSharedStoreBaseDir("handoffs", explicit ? dataDir : null, env); } catch { return null; } })();
  return { ok: true, action: "gc", dryRun, dataDir, handoffsBase, reclaimed };
}
export function maybeRunThrottledStorageGc(opts = {}) {
  const dataDir = opts.dataDir ? resolve(opts.dataDir) : defaultDataDir(opts.env ?? process.env), now = opts.now ?? Date.now();
  if (!existsSync(dataDir) || hasUnsafePathSymlink(dataDir)) return { ran: false };
  const stamp = join(dataDir, ".gc-stamp.json");
  if (isSymlink(stamp)) return { ran: false };
  try { if (existsSync(stamp) && now - lstatSync(stamp).mtimeMs < (opts.throttleMs ?? 6 * 3600e3)) return { ran: false }; } catch {}
  try { writeJsonAtomic(stamp, { at: new Date(now).toISOString(), pid: process.pid }, 0o600); return { ran: true, result: runStorageGc({ ...opts, dataDir, now }) }; } catch { return { ran: false }; }
}
