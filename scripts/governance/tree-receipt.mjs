// 계층 2 거버넌스: 작업 트리 지문(git write-tree), 턴 기준선, 완료 검증 영수증 (비잠금, 작업 트리 무오염)
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import {
  defaultDataDir, ensureDir, isSymlink, readJsonSafe, sha256, writeJsonAtomic,
} from "../core/io.mjs";

// 훅 타임아웃(5,000ms)의 절반 미만으로 상한 설정 (5,000파일 복사+비트해제 실측 중앙값 ~74ms)
export const FINGERPRINT_BUDGET_MS = 2000;
const TREE_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export function isValidTreeOid(val) {
  return typeof val === "string" && TREE_OID_RE.test(val);
}

function resolveGitPaths(cwd, budgetMs) {
  try {
    const out = execFileSync(
      "git",
      ["rev-parse", "--show-toplevel", "--git-path", "index", "--git-path", "objects"],
      { cwd, encoding: "utf8", timeout: Math.max(1, budgetMs), stdio: ["ignore", "pipe", "pipe"] },
    );
    const lines = out.trim().split(/\r?\n/);
    if (lines.length < 3 || !lines[0]) return null;
    return {
      top: lines[0],
      indexPath: resolve(cwd, lines[1]),
      objectsPath: resolve(cwd, lines[2]),
    };
  } catch {
    return null;
  }
}

function buildGitEnv(objectsPath, dataObjDir, tmpIndexPath = null) {
  const existingAlt = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const alt = existingAlt ? `${objectsPath}${delimiter}${existingAlt}` : objectsPath;
  const env = {
    ...process.env,
    GIT_OBJECT_DIRECTORY: dataObjDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alt,
    GIT_OPTIONAL_LOCKS: "0",
  };
  if (tmpIndexPath) env.GIT_INDEX_FILE = tmpIndexPath;
  return env;
}

function dataObjectsDir(dataDir, scopeKey = null) {
  const base = ensureDir(join(resolve(dataDir), "git-objects"), 0o700);
  if (!scopeKey || typeof scopeKey !== "string") return base;
  return ensureDir(join(base, sha256(scopeKey)), 0o700);
}

export function clearConversationObjects(baselineKey, dataDir = defaultDataDir()) {
  if (!baselineKey || typeof baselineKey !== "string") return;
  try { rmSync(join(resolve(dataDir), "git-objects", sha256(baselineKey)), { recursive: true, force: true }); } catch {}
}

function tmpIndexDir(dataDir) {
  return ensureDir(join(resolve(dataDir), "tmp-index"), 0o700);
}

export function baselinePath(conversationId, dataDir = defaultDataDir()) {
  return join(resolve(dataDir), "turn-baselines", `${sha256(conversationId)}.json`);
}

export function receiptPath(treeOid, dataDir = defaultDataDir()) {
  return join(resolve(dataDir), "tree-receipts", `${treeOid}.json`);
}

export function computeWorktreeFingerprint(cwd, dataDir = defaultDataDir(), opts = {}) {
  if (!cwd || typeof cwd !== "string") return null;
  const budgetMs = opts.budgetMs ?? FINGERPRINT_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const remaining = () => deadline - Date.now();
  if (remaining() <= 0) return null;

  const paths = resolveGitPaths(cwd, remaining());
  if (!paths || remaining() <= 0) return null;

  let dataObjDir;
  let ephemeralDir = null;
  let tmpIdx;
  try {
    if (opts.ephemeral) {
      const rootObj = dataObjectsDir(dataDir);
      ephemeralDir = mkdtempSync(join(rootObj, "tmp-"));
      dataObjDir = ephemeralDir;
    } else {
      dataObjDir = dataObjectsDir(dataDir, opts.scopeKey ?? null);
    }
    tmpIdx = join(tmpIndexDir(dataDir), `idx-${process.pid}-${randomBytes(8).toString("hex")}`);
  } catch {
    if (ephemeralDir) try { rmSync(ephemeralDir, { recursive: true, force: true }); } catch {}
    return null;
  }

  const env = buildGitEnv(paths.objectsPath, dataObjDir, tmpIdx);
  const runStep = (args, input = undefined) => {
    const rem = remaining();
    if (rem <= 0) throw new Error("fingerprint budget exceeded");
    return execFileSync("git", args, {
      cwd: paths.top,
      env,
      encoding: "utf8",
      timeout: rem,
      maxBuffer: 8 * 1024 * 1024,
      ...(input !== undefined ? { input } : {}),
      stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
  };

  try {
    if (existsSync(paths.indexPath) && !isSymlink(paths.indexPath)) {
      copyFileSync(paths.indexPath, tmpIdx);
      const lsOut = runStep(["ls-files", "-v", "-z"]);
      const skipWorktree = [];
      const assumeUnchanged = [];
      for (const entry of lsOut.split("\0")) {
        if (entry.length < 3) continue;
        const tag = entry[0];
        const rel = entry.slice(2);
        if (tag === "S" || tag === "s") skipWorktree.push(rel);
        if (tag >= "a" && tag <= "z") assumeUnchanged.push(rel);
      }
      if (skipWorktree.length > 0) {
        runStep(["update-index", "--no-skip-worktree", "-z", "--stdin"], skipWorktree.join("\0") + "\0");
      }
      if (assumeUnchanged.length > 0) {
        runStep(["update-index", "--no-assume-unchanged", "-z", "--stdin"], assumeUnchanged.join("\0") + "\0");
      }
    }
    runStep(["add", "-A", ":/"]);
    const oid = runStep(["write-tree"]).trim();
    return isValidTreeOid(oid) ? oid : null;
  } catch {
    return null;
  } finally {
    try { rmSync(tmpIdx, { force: true }); } catch {}
    try { rmSync(`${tmpIdx}.lock`, { force: true }); } catch {}
    if (ephemeralDir) try { rmSync(ephemeralDir, { recursive: true, force: true }); } catch {}
  }
}

export function ensureTurnBaseline(conversationId, cwd, dataDir = defaultDataDir(), turnKey = null) {
  if (!conversationId || typeof conversationId !== "string") return false;
  try {
    const p = baselinePath(conversationId, dataDir);
    if (existsSync(p)) return false;
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    const tree = computeWorktreeFingerprint(cwd, dataDir, { scopeKey: conversationId });
    writeFileSync(p, JSON.stringify({ tree: tree ?? null, turnKey: turnKey ?? null, blocks: 0 }) + "\n", { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function replaceTurnBaseline(conversationId, cwd, dataDir = defaultDataDir(), opts = {}) {
  if (!conversationId || typeof conversationId !== "string") return false;
  const { turnKey = null, force = false } = opts;
  try {
    const cur = readTurnBaseline(conversationId, dataDir);
    if (!force && cur.exists && cur.turnKey !== null && turnKey !== null && cur.turnKey === turnKey) {
      return false;
    }
    const p = baselinePath(conversationId, dataDir);
    if (!cur.exists) {
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      const tree = computeWorktreeFingerprint(cwd, dataDir, { scopeKey: conversationId });
      writeFileSync(p, JSON.stringify({ tree: tree ?? null, turnKey: turnKey ?? null, blocks: 0 }) + "\n", { flag: "wx", mode: 0o600 });
      return true;
    }
    clearConversationObjects(conversationId, dataDir);
    const tree = computeWorktreeFingerprint(cwd, dataDir, { scopeKey: conversationId });
    writeJsonAtomic(p, { tree: tree ?? null, turnKey: turnKey ?? null, blocks: 0 }, 0o600);
    return true;
  } catch {
    return false;
  }
}

export function readTurnBaseline(conversationId, dataDir = defaultDataDir()) {
  if (!conversationId || typeof conversationId !== "string") return { exists: false, tree: null, turnKey: null, blocks: 0 };
  const p = baselinePath(conversationId, dataDir);
  if (!existsSync(p) || isSymlink(p)) return { exists: false, tree: null, turnKey: null, blocks: 0 };
  const obj = readJsonSafe(p, null);
  const blocks = Number.isFinite(Number(obj?.blocks)) && Number(obj.blocks) >= 0 ? Number(obj.blocks) : 0;
  return {
    exists: true,
    tree: isValidTreeOid(obj?.tree) ? obj.tree : null,
    turnKey: obj?.turnKey ?? null,
    blocks,
  };
}

export function incrementTurnBaselineBlocks(conversationId, dataDir = defaultDataDir()) {
  if (!conversationId || typeof conversationId !== "string") return 0;
  const cur = readTurnBaseline(conversationId, dataDir);
  if (!cur.exists) return 0;
  const next = cur.blocks + 1;
  try {
    writeJsonAtomic(baselinePath(conversationId, dataDir), {
      tree: cur.tree ?? null,
      turnKey: cur.turnKey ?? null,
      blocks: next,
    }, 0o600);
    return next;
  } catch {
    return cur.blocks;
  }
}

export function resetTurnBaselineBlocks(conversationId, dataDir = defaultDataDir()) {
  if (!conversationId || typeof conversationId !== "string") return false;
  const cur = readTurnBaseline(conversationId, dataDir);
  if (!cur.exists) return false;
  try {
    writeJsonAtomic(baselinePath(conversationId, dataDir), {
      tree: cur.tree ?? null,
      turnKey: cur.turnKey ?? null,
      blocks: 0,
    }, 0o600);
    return true;
  } catch {
    return false;
  }
}

export function clearTurnBaseline(conversationId, dataDir = defaultDataDir()) {
  if (!conversationId || typeof conversationId !== "string") return;
  try { unlinkSync(baselinePath(conversationId, dataDir)); } catch {}
  clearConversationObjects(conversationId, dataDir);
}

export function recordStopDiagnostic(baselineKey, detail = {}, dataDir = defaultDataDir()) {
  if (!baselineKey || typeof baselineKey !== "string") return;
  try {
    const dir = ensureDir(resolve(dataDir), 0o700);
    appendFileSync(join(dir, "stop-diagnostics.jsonl"), JSON.stringify({
      ts: new Date().toISOString(),
      baselineKey,
      ...detail,
    }) + "\n", { mode: 0o600 });
  } catch {}
}

export function verifyTreesPath(conversationId, dataDir = defaultDataDir()) {
  return join(resolve(dataDir), "verify-trees", `${sha256(conversationId)}.json`);
}

export function recordVerifyTree(conversationId, itemKey, treeOid, dataDir = defaultDataDir()) {
  if (!conversationId || typeof conversationId !== "string" || !itemKey) return false;
  try {
    const p = verifyTreesPath(conversationId, dataDir);
    const existing = (!existsSync(p) || isSymlink(p)) ? {} : (readJsonSafe(p, {}) ?? {});
    const next = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
    next[String(itemKey)] = isValidTreeOid(treeOid) ? treeOid : null;
    writeJsonAtomic(p, next, 0o600);
    return true;
  } catch {
    return false;
  }
}

export function readVerifyTree(conversationId, itemKey, dataDir = defaultDataDir()) {
  if (!conversationId || typeof conversationId !== "string" || !itemKey) return { found: false, tree: null };
  const p = verifyTreesPath(conversationId, dataDir);
  if (!existsSync(p) || isSymlink(p)) return { found: false, tree: null };
  const map = readJsonSafe(p, null);
  if (!map || typeof map !== "object" || !Object.hasOwn(map, String(itemKey))) {
    return { found: false, tree: null };
  }
  const val = map[String(itemKey)];
  return { found: true, tree: isValidTreeOid(val) ? val : null };
}

export function writeTreeReceiptForOid(treeOid, dataDir = defaultDataDir(), diagnostic = {}) {
  if (!isValidTreeOid(treeOid)) return null;
  const p = receiptPath(treeOid, dataDir);
  writeJsonAtomic(p, {
    tree: treeOid,
    _diagnostic: { ...diagnostic, issuedAt: new Date().toISOString() },
  }, 0o600);
  return treeOid;
}

export function writeTreeReceipt(cwd, dataDir = defaultDataDir(), diagnostic = {}) {
  const tree = computeWorktreeFingerprint(cwd, dataDir, { ephemeral: true });
  return writeTreeReceiptForOid(tree, dataDir, diagnostic);
}

export function hasTreeReceipt(treeOid, dataDir = defaultDataDir()) {
  if (!isValidTreeOid(treeOid)) return false;
  const p = receiptPath(treeOid, dataDir);
  try {
    const st = lstatSync(p);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function diffTreesChangedFiles(cwd, baseTree, curTree, dataDir = defaultDataDir(), opts = {}) {
  if (!isValidTreeOid(baseTree) || !isValidTreeOid(curTree)) return null;
  const budgetMs = opts.budgetMs ?? FINGERPRINT_BUDGET_MS;
  const paths = resolveGitPaths(cwd, budgetMs);
  if (!paths) return null;
  try {
    const env = buildGitEnv(paths.objectsPath, dataObjectsDir(dataDir, opts.scopeKey ?? null));
    const out = execFileSync(
      "git",
      ["diff-tree", "-r", "--name-only", "-z", baseTree, curTree],
      { cwd: paths.top, env, encoding: "utf8", timeout: budgetMs, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    );
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}
