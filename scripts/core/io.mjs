// 계층 1 공유 코어: 원자적 O_NOFOLLOW I/O, startTicks+graveyard 잠금, fail-closed 로컬 FS 가드, CLI 래퍼
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants as fsConst, existsSync, fstatSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DATA_DIR_ENV, RESERVED_KEYS } from "../governance/constants.mjs";
export const MAX_JSON_BYTES = 256 * 1024;
export const LOCK_RETRY_MS = 15;
export const LOCK_TIMEOUT_MS = 5000;
const LOCAL_FS_TYPES = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "tmpfs", "apfs", "hfs"]);
const CLOUD_DIR_RE = /^(?:Dropbox|OneDrive|Google Drive|GoogleDrive|iCloud Drive|iCloudDrive|Mobile Documents|CloudStorage|Box|Nextcloud|ownCloud)(?:$|[ (-])/i;
const DARWIN_STAMP_RE = /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {0,1}\d{1,2} \d\d:\d\d:\d\d \d{4}$/;
export function sha256(input) {
  return createHash("sha256").update(typeof input === "string" ? input : Buffer.from(input)).digest("hex");
}
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined && !RESERVED_KEYS.has(k)).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}
export function safeParseJson(text, fallback = null) {
  if (typeof text !== "string" || !text.trim()) return fallback;
  try {
    return JSON.parse(text, (k, v) => (RESERVED_KEYS.has(k) ? undefined : v));
  } catch { return fallback; }
}
export function defaultDataDir(env = process.env) {
  const raw = env[DATA_DIR_ENV] || env.PLUGIN_DATA || env.CLAUDE_PLUGIN_DATA || env.AGY_PLUGIN_DATA;
  return raw?.trim() ? resolve(raw.trim()) : join(env.HOME?.trim() || homedir(), ".gemini", "antigravity-cli", "plugin-data", "hstack");
}
function resolvePinnedHandoffRoot(explicitDataDir, env) {
  const pinned = explicitDataDir || env[DATA_DIR_ENV] || env.PLUGIN_DATA;
  if (pinned && String(pinned).trim()) return resolve(String(pinned).trim());
  const hostRaw = env.CLAUDE_PLUGIN_DATA || env.AGY_PLUGIN_DATA;
  if (!hostRaw || !hostRaw.trim()) return null;
  const resolved = resolve(hostRaw.trim()), home = resolve(env.HOME?.trim() || homedir());
  const prefixes = [join(resolveClaudeConfigDir(env), "plugins", "data"), join(home, ".gemini", "antigravity-cli", "plugin-data")];
  return prefixes.some((p) => resolved === p || resolved.startsWith(`${p}/`)) ? null : resolved;
}
export const isIsolatedHandoffEnv = (explicitDataDir = null, env = process.env) => Boolean(resolvePinnedHandoffRoot(explicitDataDir, env));
export function resolveSharedHandoffBaseDir(explicitDataDir = null, env = process.env) {
  const iso = resolvePinnedHandoffRoot(explicitDataDir, env);
  return iso ? join(iso, "handoffs") : join(resolve(env.HOME?.trim() || homedir()), ".hstack", "handoffs");
}
export function legacyHandoffSearchRoots(env = process.env) {
  const home = env.HOME?.trim() || homedir(), canonical = resolveSharedHandoffBaseDir(null, env);
  const cands = [join(home, ".gemini", "antigravity-cli", "plugin-data", "hstack", "handoffs")], claudeData = join(resolveClaudeConfigDir(env), "plugins", "data");
  try { if (existsSync(claudeData) && !isSymlink(claudeData)) for (const d of readdirSync(claudeData)) { const sub = join(claudeData, d); if (!isSymlink(sub)) cands.push(join(sub, "handoffs")); } } catch {}
  return [...new Set(cands.map((p) => resolve(p)))].filter((p) => { if (p === canonical || isSymlink(p)) return false; try { return lstatSync(p).isDirectory(); } catch { return false; } });
}
export function resolveClaudeConfigDir(env = process.env) {
  return resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".claude"));
}
export function ensureDir(dirPath, mode = 0o700) {
  mkdirSync(dirPath, { recursive: true, mode });
  return dirPath;
}
export function isSymlink(filePath) {
  try { return lstatSync(filePath).isSymbolicLink(); } catch { return false; }
}
export function openNoFollowRead(filePath, maxBytes = MAX_JSON_BYTES) {
  let fd = -1;
  try {
    const flags = fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0) | (fsConst.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(fd, "utf8");
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
export function readJsonSafe(filePath, fallback = null, maxBytes = MAX_JSON_BYTES) {
  const raw = openNoFollowRead(filePath, maxBytes);
  return raw === null ? fallback : safeParseJson(raw, fallback);
}
export function writeFileAtomic(filePath, content, mode = 0o600) {
  const abs = resolve(filePath);
  const dir = dirname(abs);
  ensureDir(dir);
  if (isSymlink(abs)) throw new Error(`Refusing to overwrite symlink: ${abs}`);
  const tmp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
  let fd = -1;
  try {
    const flags = fsConst.O_WRONLY | fsConst.O_CREAT | fsConst.O_EXCL | (fsConst.O_NOFOLLOW ?? 0);
    fd = openSync(tmp, flags, mode);
    writeFileSync(fd, content, "utf8");
    closeSync(fd); fd = -1;
    renameSync(tmp, abs);
  } catch (err) {
    if (fd >= 0) try { closeSync(fd); } catch {}
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}
export function writeJsonAtomic(filePath, data, mode = 0o600) {
  writeFileAtomic(filePath, JSON.stringify(data, null, 2) + "\n", mode);
}
// startTicks 기반 PID 재사용 방어 + 1회용 recovery ticket(graveyard) 동기 잠금
function validStart(val) {
  if (typeof val !== "string" || !val) return false;
  return process.platform === "linux" ? /^(?:0|[1-9]\d*)$/.test(val)
    : process.platform === "darwin" && DARWIN_STAMP_RE.test(val);
}
export function readProcessStartTicks(pid) {
  try {
    if (process.platform === "linux") {
      const s = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = s.slice(s.lastIndexOf(")") + 2).split(" ")[19];
      return validStart(ticks) ? ticks : null;
    }
    if (process.platform === "darwin") {
      const out = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC0" }, timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
      }).trim().replace(/\s+/g, " ");
      return validStart(out) ? out : null;
    }
  } catch {}
  return null;
}
function isOwnerConfirmedStale(owner) {
  if (!owner || typeof owner !== "object") return false;
  if (owner.host && owner.host !== hostname()) return false;
  const pid = Number(owner.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); } catch (err) {
    if (err?.code === "ESRCH") return true;
    return false;
  }
  if (!owner.startTicks) return false;
  const cur = readProcessStartTicks(pid);
  return cur !== null && cur !== String(owner.startTicks).replace(/\s+/g, " ");
}
function readLockOwner(lockDir) {
  try {
    if (!lstatSync(lockDir).isDirectory()) return "INVALID";
    const raw = openNoFollowRead(join(lockDir, "owner.json"), 4096);
    if (raw === null) return null;
    const o = safeParseJson(raw, null);
    if (!o || !Number.isSafeInteger(o.pid) || typeof o.lockToken !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(o.lockToken)) return "INVALID";
    return o;
  } catch (err) { return err?.code === "ENOENT" ? null : "INVALID"; }
}
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {
    const end = Date.now() + ms; while (Date.now() < end) {}
  }
}
export function withFileLock(lockPath, fn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? 15_000;
  const abs = resolve(lockPath);
  const rootDir = dirname(abs);
  ensureDir(rootDir);
  const myTicks = readProcessStartTicks(process.pid);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let unpublishedSince = 0;
  while (true) {
    try {
      mkdirSync(abs, { mode: 0o700 });
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
    try {
      const st = lstatSync(abs);
      if (st.isFile()) {
        const raw = openNoFollowRead(abs, 4096);
        const old = safeParseJson(raw, null);
        if ((old && isOwnerConfirmedStale(old)) || Date.now() - st.mtimeMs > staleMs) {
          try { unlinkSync(abs); } catch {}
          continue;
        }
      } else if (st.isDirectory()) {
        const owner = readLockOwner(abs);
        if (owner === null) {
          unpublishedSince ||= Date.now();
          if (Date.now() - unpublishedSince >= 500) {
            throw Object.assign(new Error("Lock owner not published"), { code: "ERR_LOCK_RECOVERY_REQUIRED", status: "held" });
          }
        } else if (owner !== "INVALID") {
          unpublishedSince = 0;
          if (isOwnerConfirmedStale(owner) || (!owner.startTicks && Date.now() - (owner.acquiredAtMs ?? 0) > staleMs)) {
            const graves = join(rootDir, ".lock-graveyard");
            ensureDir(graves, 0o700);
            try {
              mkdirSync(join(abs, `.recover.${owner.lockToken}`), { mode: 0o700 });
              if (readLockOwner(abs)?.lockToken === owner.lockToken) {
                renameSync(abs, join(graves, `lock.${owner.lockToken}.${randomUUID()}`));
                continue;
              }
            } catch {}
          }
        }
      }
    } catch (err) {
      if (err?.code === "ERR_LOCK_RECOVERY_REQUIRED") throw err;
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`Lock busy: ${abs}`), { code: "ERR_LOCK_BUSY", status: "held" });
    }
    sleepSync(LOCK_RETRY_MS);
  }
  const staging = join(abs, `owner.${token}.tmp`);
  const ownerRec = { host: hostname(), pid: process.pid, startTicks: myTicks, lockToken: token, acquiredAtMs: Date.now() };
  writeFileSync(staging, JSON.stringify(ownerRec) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(staging, join(abs, "owner.json"));
  try {
    return fn();
  } finally {
    const retired = join(rootDir, `.released.${token}`);
    try {
      if (readLockOwner(abs)?.lockToken === token) {
        renameSync(abs, retired);
        rmSync(retired, { recursive: true, force: true });
      }
    } catch {}
  }
}
export function runGit(cwd, args, opts = {}) {
  try {
    const stdout = execFileSync("git", args, {
      cwd, encoding: "utf8", timeout: opts.timeout ?? 5000,
      maxBuffer: opts.maxBuffer ?? 2 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      ok: false, status: typeof err?.status === "number" ? err.status : 1,
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : String(err?.message ?? ""),
    };
  }
}
export function resolveGitRootFast(startDir) {
  if (!startDir || typeof startDir !== "string") return null;
  let dir = resolve(startDir);
  try { if (existsSync(dir) && !statSync(dir).isDirectory()) dir = dirname(dir); } catch { return null; }
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      try { return realpathSync(dir); } catch { return dir; }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const res = runGit(resolve(startDir), ["rev-parse", "--show-toplevel"], { timeout: 2500 });
  if (res.ok && res.stdout.trim()) {
    try { return realpathSync(res.stdout.trim()); } catch { return res.stdout.trim(); }
  }
  return null;
}
export function computeWorkspaceKey(cwd, gitRoot = null) {
  let root = gitRoot || resolveGitRootFast(cwd) || resolve(cwd || process.cwd());
  try {
    const dotGit = join(root, ".git"), dgRaw = lstatSync(dotGit).isFile() ? openNoFollowRead(dotGit, 4096) : null;
    const m = dgRaw ? /^gitdir:\s*(.+)$/m.exec(dgRaw) : null;
    if (m) {
      const gd = resolve(root, m[1].trim()), cm = join(gd, "commondir"), cmRaw = openNoFollowRead(cm, 4096);
      const common = cmRaw && cmRaw.trim() ? resolve(gd, cmRaw.trim()) : (/[\\/]worktrees[\\/][^\\/]+$/.test(gd) ? dirname(dirname(gd)) : "");
      if (common && existsSync(common) && !isSymlink(common) && existsSync(join(common, "HEAD")) && !isSymlink(join(common, "HEAD")) && lstatSync(dirname(common)).isDirectory()) root = dirname(common);
    }
  } catch {}
  try { root = realpathSync(root); } catch {}
  return sha256(root).slice(0, 16);
}
export function normalizeRelPath(filePath, rootDir) {
  if (!filePath || typeof filePath !== "string") return "";
  const cleaned = filePath.trim();
  if (!cleaned) return "";
  const base = rootDir ? resolve(rootDir) : process.cwd();
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(base, cleaned);
  const rel = relative(base, abs).replace(/\\/g, "/");
  return rel.startsWith("..") ? cleaned.replace(/\\/g, "/") : rel.replace(/^\.\//, "");
}
// Fail-closed 로컬 파일시스템 가드: 클라우드/네트워크 경로, 원격 마운트, 식별 불가 마운트를 모두 거부한다.
const unsupportedFs = (msg, cause) => Object.assign(new Error(msg, { cause }), { code: "ERR_UNSUPPORTED_FS" });
const unescapeMount = (v) => v.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
function checkFsPathName(p) {
  if (/^(?:\/\/|\\\\|[A-Za-z]:[\\/])/.test(p) || /^\/mnt\/[a-z](?:\/|$)/i.test(p)
      || p.split("/").some((seg) => CLOUD_DIR_RE.test(seg))) {
    throw unsupportedFs(`로컬 비동기화 파일시스템이 필요합니다: ${p}`);
  }
}
function probeLocalFsTypeSync(canonicalAncestor) {
  if (process.platform === "darwin") {
    for (const type of ["apfs", "hfs"]) {
      try {
        execFileSync("/bin/df", ["-T", type, canonicalAncestor], { timeout: 3000, stdio: "ignore" });
        return type;
      } catch (err) { if (err?.status !== 1) throw err; }
    }
    throw unsupportedFs(`지원되지 않는 파일시스템: ${canonicalAncestor}`);
  }
  if (process.platform !== "linux") throw unsupportedFs("POSIX 로컬 파일시스템만 지원합니다");
  const mounts = readFileSync("/proc/self/mountinfo", "utf8");
  let best = -1, match = undefined;
  for (const line of mounts.trimEnd().split("\n")) {
    const [fields, fsPart] = line.split(" - ");
    if (!fields || !fsPart) continue;
    const cols = fields.split(" ");
    const mount = unescapeMount(cols[4] ?? "");
    if (mount !== "/" && canonicalAncestor !== mount && !canonicalAncestor.startsWith(`${mount}/`)) continue;
    if (mount.length < best) continue;
    match = mount.length === best ? undefined : { type: fsPart.split(" ")[0], root: unescapeMount(cols[3] ?? ""), mount };
    best = mount.length;
  }
  if (!match) throw unsupportedFs(`마운트를 식별할 수 없습니다: ${canonicalAncestor}`);
  checkFsPathName(join(match.root, canonicalAncestor.slice(match.mount.length)));
  return match.type;
}
export function assertLocalFs(targetPath, opts = {}) {
  if (typeof targetPath !== "string" || !targetPath || targetPath.includes("\0")) throw unsupportedFs("디렉터리 경로가 필요합니다");
  checkFsPathName(targetPath);
  const abs = resolve(targetPath);
  checkFsPathName(abs);
  try {
    let existing = abs;
    while (true) {
      try { lstatSync(existing); break; } catch (err) {
        if (err?.code !== "ENOENT") throw err;
        const parent = dirname(existing);
        if (parent === existing) break;
        existing = parent;
      }
    }
    const ancestor = realpathSync(existing);
    if (!lstatSync(ancestor).isDirectory()) throw unsupportedFs(`디렉터리가 아닙니다: ${existing}`);
    const canonical = resolve(ancestor, ...abs.slice(existing.length).split("/").filter(Boolean));
    checkFsPathName(canonical);
    const probe = opts.probeFs ?? probeLocalFsTypeSync;
    const fsType = probe(ancestor);
    if (!LOCAL_FS_TYPES.has(fsType)) throw unsupportedFs(`지원되지 않는 파일시스템(${String(fsType)}): ${ancestor}`);
    return canonical;
  } catch (err) {
    if (err?.code === "ERR_UNSUPPORTED_FS") throw err;
    throw unsupportedFs(`로컬 파일시스템 검증 실패: ${targetPath}`, err);
  }
}
export function readStdinUtf8() {
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}
export function runHookCli(handler, opts = {}) {
  const failClosedDeny = opts.failClosedDeny ?? false;
  const host = opts.host ?? "antigravity";
  try {
    const raw = readStdinUtf8();
    const out = handler(raw);
    if (out !== undefined && out !== null) {
      process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
    }
  } catch (err) {
    if (failClosedDeny) {
      const reason = `[hstack:훅오류차단] 훅 처리 중 내부 오류가 발생해 안전을 위해 도구 실행을 보류했습니다: ${String(err?.message ?? err).slice(0, 160)}`;
      const denyPayload = host === "claude"
        ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }
        : { decision: "deny", reason };
      process.stdout.write(JSON.stringify(denyPayload));
      return;
    }
    process.stdout.write("{}");
  }
}
export function makeTempPath(prefix = "hstack-") {
  return join(tmpdir(), `${prefix}${randomBytes(6).toString("hex")}`);
}
