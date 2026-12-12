// 계층 1 공유 코어: O_NOFOLLOW 원자적 I/O, startTicks 디렉터리 잠금, 경로·Git 경계, 비동기 프로세스 그룹 실행기
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants as fsConst, existsSync, fstatSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { DATA_DIR_ENV, isReservedName, RESERVED_KEYS } from "../governance/constants.mjs";

export const MAX_JSON_BYTES = 256 * 1024;
export const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const STRIP_REVIVER = (k, v) => (RESERVED_KEYS.has(k) ? undefined : v);

export const sha256 = (input) => createHash("sha256").update(typeof input === "string" ? input : Buffer.from(input)).digest("hex");
export function safeParseJson(text, fallback = null) {
  if (typeof text !== "string" || !text.trim()) return fallback;
  try {
    return /"(?:__proto__|prototype|constructor)"|\\u/.test(text) ? JSON.parse(text, STRIP_REVIVER) : JSON.parse(text);
  } catch { return fallback; }
}
export const resolveClaudeConfigDir = (env = process.env) => resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".claude"));
function hostPluginPrefixes(env) {
  const home = resolve(env.HOME?.trim() || homedir());
  return [join(resolveClaudeConfigDir(env), "plugins", "data"), join(home, ".gemini", "antigravity-cli", "plugin_data"), join(home, ".gemini", "antigravity-cli", "plugin-data")];
}
function safePluginDataEnv(env) {
  const raw = env.PLUGIN_DATA?.trim();
  if (!raw) return null;
  const p = resolve(raw);
  for (const pre of hostPluginPrefixes(env)) {
    if (p === pre) return null;
    if (p.startsWith(`${pre}/`)) {
      const top = p.slice(pre.length + 1).split("/")[0];
      if (top !== "hstack" && !top.startsWith("hstack-")) return null;
    }
  }
  return p;
}
export function defaultDataDir(env = process.env) {
  const explicit = env[DATA_DIR_ENV]?.trim();
  if (explicit) return resolve(explicit);
  const pd = safePluginDataEnv(env);
  if (pd) return pd;
  const host = (env.CLAUDE_PLUGIN_DATA || env.AGY_PLUGIN_DATA)?.trim();
  return host ? resolve(host) : join(resolve(env.HOME?.trim() || homedir()), ".gemini", "antigravity-cli", "plugin_data", "hstack");
}
export function resolveSharedStoreBaseDir(subDir = "handoffs", explicitDataDir = null, env = process.env) {
  if (isReservedName(subDir)) throw new Error(`유효하지 않은 스토어 경로: ${subDir}`);
  const pinned = explicitDataDir || env[DATA_DIR_ENV];
  if (pinned && String(pinned).trim()) return join(resolve(String(pinned).trim()), subDir);
  const cand = [safePluginDataEnv(env), env.CLAUDE_PLUGIN_DATA?.trim(), env.AGY_PLUGIN_DATA?.trim()].find(Boolean);
  if (cand) {
    const r = resolve(cand);
    if (!hostPluginPrefixes(env).some((p) => r === p || r.startsWith(`${p}/`))) return join(r, subDir);
  }
  return join(resolve(env.HOME?.trim() || homedir()), ".hstack", subDir);
}
export const resolveSharedHandoffBaseDir = (explicitDataDir = null, env = process.env) => resolveSharedStoreBaseDir("handoffs", explicitDataDir, env);
export const ensureDir = (dirPath, mode = 0o700) => { mkdirSync(dirPath, { recursive: true, mode }); return dirPath; };
export function isSymlink(filePath) { try { return lstatSync(filePath).isSymbolicLink(); } catch { return false; } }
export function hasUnsafePathSymlink(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return false;
  let cur = resolve(targetPath);
  for (let i = 0; i < 64; i++) {
    if (isSymlink(cur)) return true;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}
export function openNoFollowRead(filePath, maxBytes = MAX_JSON_BYTES) {
  let fd = -1;
  try {
    fd = openSync(filePath, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0) | (fsConst.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    return (!st.isFile() || st.size > maxBytes) ? null : readFileSync(fd, "utf8");
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
export const readJsonSafe = (filePath, fallback = null, maxBytes = MAX_JSON_BYTES) => {
  const raw = openNoFollowRead(filePath, maxBytes);
  return raw === null ? fallback : safeParseJson(raw, fallback);
};
export function writeFileAtomic(filePath, content, mode = 0o600) {
  const abs = resolve(filePath), dir = dirname(abs);
  ensureDir(dir);
  if (isSymlink(abs)) throw new Error(`Refusing to overwrite symlink: ${abs}`);
  const tmp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
  let fd = -1;
  try {
    fd = openSync(tmp, fsConst.O_WRONLY | fsConst.O_CREAT | fsConst.O_EXCL | (fsConst.O_NOFOLLOW ?? 0), mode);
    writeFileSync(fd, content, "utf8");
    closeSync(fd); fd = -1;
    renameSync(tmp, abs);
  } catch (err) {
    if (fd >= 0) try { closeSync(fd); } catch {}
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}
export const writeJsonAtomic = (filePath, data, mode = 0o600) => writeFileAtomic(filePath, JSON.stringify(data, null, 2) + "\n", mode);
export function readProcessStartTicks(pid) {
  try {
    if (process.platform === "linux") {
      const s = readFileSync(`/proc/${pid}/stat`, "utf8");
      const t = s.slice(s.lastIndexOf(")") + 2).split(" ")[19];
      return /^(?:0|[1-9]\d*)$/.test(t) ? t : null;
    }
  } catch {}
  return null;
}
function isStaleOwner(o) {
  if (!o || typeof o !== "object" || (o.host && o.host !== hostname())) return false;
  const pid = Number(o.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); } catch (e) { return e?.code === "ESRCH"; }
  if (!o.startTicks) return false;
  const cur = readProcessStartTicks(pid);
  return cur !== null && cur !== String(o.startTicks);
}
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { const end = Date.now() + ms; while (Date.now() < end) {} }
}
export function withFileLock(lockPath, fn, { timeoutMs = 1500, staleMs = 15_000 } = {}) {
  const abs = resolve(lockPath), rootDir = dirname(abs), token = randomUUID(), deadline = Date.now() + timeoutMs;
  ensureDir(rootDir);
  while (true) {
    try { mkdirSync(abs, { mode: 0o700 }); break; }
    catch (err) { if (err?.code !== "EEXIST") throw err; }
    try {
      const st = lstatSync(abs);
      const expired = Date.now() - st.mtimeMs > staleMs;
      if (st.isFile() && expired) { try { unlinkSync(abs); } catch {} continue; }
      if (st.isDirectory()) {
        const owner = readJsonSafe(join(abs, "owner.json"), null, 4096);
        if ((owner && isStaleOwner(owner)) || ((!owner || !owner.startTicks) && expired)) {
          const grave = join(rootDir, `.stale.${randomUUID()}`);
          try { renameSync(abs, grave); rmSync(grave, { recursive: true, force: true }); continue; } catch {}
        }
      }
    } catch {}
    if (Date.now() >= deadline) throw Object.assign(new Error(`Lock busy: ${abs}`), { code: "ERR_LOCK_BUSY" });
    sleepSync(15);
  }
  try {
    writeJsonAtomic(join(abs, "owner.json"), { host: hostname(), pid: process.pid, startTicks: readProcessStartTicks(process.pid), lockToken: token, acquiredAtMs: Date.now() }, 0o600);
    return fn();
  } finally {
    try {
      const cur = readJsonSafe(join(abs, "owner.json"), null, 4096);
      if (cur && cur.lockToken === token) {
        const ret = join(rootDir, `.rel.${token}`);
        renameSync(abs, ret);
        rmSync(ret, { recursive: true, force: true });
      }
    } catch {}
  }
}
export function cleanGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[k];
  return env;
}
export function runGit(cwd, args, opts = {}) {
  try {
    const stdout = execFileSync("git", args, { cwd, env: opts.env ?? cleanGitEnv(), encoding: "utf8", timeout: opts.timeout ?? 5000, maxBuffer: opts.maxBuffer ?? 2 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, status: 0, stdout, stderr: "" };
  } catch (err) {
    return { ok: false, status: typeof err?.status === "number" ? err.status : 1, stdout: String(err?.stdout ?? ""), stderr: String(err?.stderr ?? err?.message ?? "") };
  }
}
export function resolveGitRootFast(startDir) {
  if (!startDir || typeof startDir !== "string") return null;
  let dir = resolve(startDir);
  try { if (existsSync(dir) && !statSync(dir).isDirectory()) dir = dirname(dir); } catch { return null; }
  for (let i = 0; i < 64; i++) {
    if (existsSync(join(dir, ".git"))) { try { return realpathSync(dir); } catch { return dir; } }
    const p = dirname(dir);
    if (p === dir) return null;
    dir = p;
  }
  const r = runGit(resolve(startDir), ["rev-parse", "--show-toplevel"], { timeout: 2500 });
  return r.ok && r.stdout.trim() ? (() => { try { return realpathSync(r.stdout.trim()); } catch { return r.stdout.trim(); } })() : null;
}
export function computeWorkspaceKey(cwd, gitRoot = null) {
  let root = gitRoot || resolveGitRootFast(cwd) || resolve(cwd || process.cwd());
  try {
    const dotGit = join(root, ".git");
    const dgRaw = lstatSync(dotGit).isFile() ? openNoFollowRead(dotGit, 4096) : null;
    const m = dgRaw ? /^gitdir:\s*(.+)$/m.exec(dgRaw) : null;
    if (m) {
      const gd = resolve(root, m[1].trim()), cmRaw = openNoFollowRead(join(gd, "commondir"), 4096);
      const common = cmRaw?.trim() ? resolve(gd, cmRaw.trim()) : (/[\\/]worktrees[\\/][^\\/]+$/.test(gd) ? dirname(dirname(gd)) : "");
      if (common && existsSync(join(common, "HEAD")) && !isSymlink(common)) root = dirname(common);
    }
  } catch {}
  try { root = realpathSync(root); } catch {}
  return sha256(root).slice(0, 16);
}
export function resolvePathRealOrMissing(targetPath, maxDepth = 64) {
  let cur = resolve(targetPath);
  const tail = [];
  for (let i = 0; i < maxDepth; i++) {
    try { lstatSync(cur); }
    catch (err) {
      if (err?.code === "ELOOP" || err?.code === "EACCES" || err?.code === "EPERM") return { unresolvable: true, realAbs: null };
      const p = dirname(cur);
      if (p === cur) break;
      tail.push(basename(cur)); cur = p; continue;
    }
    try { const r = realpathSync(cur); return { unresolvable: false, realAbs: tail.length ? join(r, ...tail.reverse()) : r }; }
    catch { return { unresolvable: true, realAbs: null }; }
  }
  return { unresolvable: true, realAbs: null };
}
export function normalizeRelPath(filePath, rootDir) {
  if (!filePath || typeof filePath !== "string") return "";
  const cleaned = filePath.trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  const base = rootDir ? resolve(rootDir) : process.cwd();
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(base, cleaned);
  const isOutside = (r) => r === ".." || r.startsWith("../");
  let rel = relative(base, abs).replace(/\\/g, "/");
  if (isOutside(rel)) {
    const rb = resolvePathRealOrMissing(base).realAbs ?? base;
    const ra = resolvePathRealOrMissing(abs).realAbs ?? abs;
    const rr = relative(rb, ra).replace(/\\/g, "/");
    if (!isOutside(rr)) rel = rr;
  }
  if (isOutside(rel)) return isAbsolute(cleaned) ? posix.normalize(abs.replace(/\\/g, "/")) : posix.normalize(cleaned);
  return rel.replace(/^\.\//, "");
}
export function runHookCli(handler, { failClosedDeny = false, host = "antigravity" } = {}) {
  try {
    const raw = (() => { try { return readFileSync(0, "utf8"); } catch { return ""; } })();
    const out = handler(raw);
    if (out !== undefined && out !== null) process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
  } catch (err) {
    if (!failClosedDeny) { process.stdout.write("{}"); return; }
    const reason = `[hstack:훅오류차단] 훅 처리 중 내부 오류가 발생했습니다: ${String(err?.message ?? err).slice(0, 160)}`;
    process.stdout.write(JSON.stringify(host === "claude"
      ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }
      : { decision: "deny", reason }));
  }
}
export function runSubprocessAsync(bin, args, { cwd, env, input = "", timeout = 600_000, maxBuffer = DEFAULT_MAX_BUFFER_BYTES, signal = null } = {}) {
  const isPosix = process.platform !== "win32", safeTimeout = Math.max(10, Number(timeout) || 600_000);
  if (signal?.aborted) return Promise.resolve({ status: 130, signal: null, stdout: "", stderr: "", timedOut: false, error: Object.assign(new Error("Aborted"), { code: "ABORT_ERR" }) });
  return new Promise((done) => {
    let child;
    try { child = spawn(bin, args, { cwd, env, detached: isPosix, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { done({ status: 1, signal: null, stdout: "", stderr: "", timedOut: false, error }); return; }
    const out = [], err = [];
    let ob = 0, eb = 0, settled = false, timedOut = false, aborted = false, overflow = false, reaping = false, spawnErr = null, code = null, sig = null;
    let killTimer = null, exitTimer = null;
    const killGrp = (s) => { try { if (isPosix && child.pid) process.kill(-child.pid, s); else child.kill(s); } catch {} };
    const finish = (c, s) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (exitTimer) clearTimeout(exitTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (reaping || timedOut || aborted || overflow) killGrp("SIGKILL");
      const error = spawnErr || (aborted ? Object.assign(new Error("Aborted"), { code: "ABORT_ERR" }) : (timedOut ? Object.assign(new Error(`Command timed out after ${safeTimeout}ms`), { code: "ETIMEDOUT" }) : (overflow ? Object.assign(new Error("maxBuffer exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }) : null)));
      const st = error ? (aborted ? 130 : (timedOut ? 124 : (c ?? 1))) : (c ?? 0);
      done({ status: st, signal: s ?? sig, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut, error });
    };
    const reapThenFinish = (c, s) => {
      if (settled || reaping) return;
      reaping = true;
      killGrp("SIGTERM");
      killTimer = setTimeout(() => { killGrp("SIGKILL"); finish(c, s); }, 150);
    };
    const onAbort = () => { aborted = true; reapThenFinish(130, "SIGTERM"); };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; reapThenFinish(124, "SIGTERM"); }, safeTimeout);
    const push = (bufs, isOut, chunk) => {
      if (settled || overflow) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const rem = maxBuffer - (isOut ? ob : eb);
      if (b.length > rem) { if (rem > 0) bufs.push(b.subarray(0, rem)); overflow = true; reapThenFinish(1, "SIGKILL"); return; }
      bufs.push(b); if (isOut) ob += b.length; else eb += b.length;
    };
    child.stdout?.on("data", (c) => push(out, true, c));
    child.stderr?.on("data", (c) => push(err, false, c));
    child.stdin?.on("error", () => {});
    child.once("error", (e) => { spawnErr = e; finish(1, null); });
    child.once("exit", (c, s) => { code = c; sig = s; if (!reaping) { exitTimer = setTimeout(() => finish(code, sig), 80); exitTimer.unref(); } });
    child.once("close", (c, s) => { if (!reaping) finish(c ?? code, s ?? sig); });
    try { input ? child.stdin?.end(input, "utf8") : child.stdin?.end(); } catch {}
  });
}
