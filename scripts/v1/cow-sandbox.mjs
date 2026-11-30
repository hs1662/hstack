// hstack v1.0 DR-01 Runtime: Unprivileged OverlayFS Copy-on-Write Sandbox + Kernel Landlock Self-Restriction,
// Cross-Platform Capability Negotiation, Direct upperdir Merkle Diff, and Safe Atomic Delta Application.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { release, tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { covers } from "../graph/admission.mjs";
import { probeCowSupport, scanOverlayUpper } from "./hlc-ledger.mjs";

const UNSAFE_OVERLAY_PATH_RE = /[,:\0\r\n]/;
const LANDLOCK_SYSCALL_NR = Object.freeze({
  x64: { create: 444, add: 445, restrict: 446 },
  arm64: { create: 444, add: 445, restrict: 446 },
});

// Python 3 stdlib ctypes Landlock ABI v1+ launcher: enforces PR_SET_NO_NEW_PRIVS and restricts
// all filesystem write/remove/create operations strictly to allowed RW paths (never lowerDir).
const LANDLOCK_LAUNCHER_PY = `
import ctypes, json, os, sys

SYS_CREATE = int(sys.argv[1])
SYS_ADD = int(sys.argv[2])
SYS_RESTRICT = int(sys.argv[3])
rw_paths = json.loads(sys.argv[4])
cmd = sys.argv[5:]

if not cmd:
    sys.stderr.write("landlock launcher requires argv\\n")
    sys.exit(126)

libc = ctypes.CDLL("libc.so.6", use_errno=True)
PR_SET_NO_NEW_PRIVS = 38
if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
    err = ctypes.get_errno()
    sys.stderr.write(f"prctl(PR_SET_NO_NEW_PRIVS) failed: errno={err}\\n")
    sys.exit(126)

# Probe running kernel Landlock ABI version and dynamically include REFER (v2) / TRUNCATE (v3).
LANDLOCK_CREATE_RULESET_VERSION = 1 << 0
abi = libc.syscall(SYS_CREATE, None, 0, LANDLOCK_CREATE_RULESET_VERSION)
if abi < 1:
    abi = 1

# Landlock ABI v1 write/mutate access flags (read & execute remain open for shared libs/binaries).
WRITE_MASK = (
    (1 << 1)  |  # WRITE_FILE
    (1 << 4)  |  # REMOVE_DIR
    (1 << 5)  |  # REMOVE_FILE
    (1 << 6)  |  # MAKE_CHAR
    (1 << 7)  |  # MAKE_DIR
    (1 << 8)  |  # MAKE_REG
    (1 << 9)  |  # MAKE_SOCK
    (1 << 10) |  # MAKE_FIFO
    (1 << 11) |  # MAKE_BLOCK
    (1 << 12)    # MAKE_SYM
)
FILE_WRITE_MASK = (1 << 1)
if abi >= 2:
    WRITE_MASK |= (1 << 13)       # REFER
if abi >= 3:
    WRITE_MASK |= (1 << 14)       # TRUNCATE
    FILE_WRITE_MASK |= (1 << 14)  # TRUNCATE

class RulesetAttr(ctypes.Structure):
    _fields_ = [("handled_access_fs", ctypes.c_uint64)]

class PathBeneathAttr(ctypes.Structure):
    _pack_ = 1
    _fields_ = [
        ("allowed_access", ctypes.c_uint64),
        ("parent_fd", ctypes.c_int32),
    ]

attr = RulesetAttr(handled_access_fs=WRITE_MASK)
ruleset_fd = libc.syscall(SYS_CREATE, ctypes.byref(attr), ctypes.sizeof(attr), 0)
if ruleset_fd < 0:
    err = ctypes.get_errno()
    sys.stderr.write(f"landlock_create_ruleset failed: errno={err}\\n")
    sys.exit(126)

O_PATH = 0o10000000
O_CLOEXEC = 0o2000000
LANDLOCK_RULE_PATH_BENEATH = 1

for p in rw_paths:
    if not p or not os.path.exists(p):
        continue
    fd = os.open(p, O_PATH | O_CLOEXEC)
    try:
        is_dir = os.path.isdir(p)
        rule = PathBeneathAttr(
            allowed_access=WRITE_MASK if is_dir else FILE_WRITE_MASK,
            parent_fd=fd,
        )
        rc = libc.syscall(SYS_ADD, ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, ctypes.byref(rule), 0)
        if rc != 0:
            err = ctypes.get_errno()
            sys.stderr.write(f"landlock_add_rule({p}) failed: errno={err}\\n")
            sys.exit(126)
    finally:
        os.close(fd)

if libc.syscall(SYS_RESTRICT, ruleset_fd, 0) != 0:
    err = ctypes.get_errno()
    sys.stderr.write(f"landlock_restrict_self failed: errno={err}\\n")
    sys.exit(126)
os.close(ruleset_fd)

os.execvp(cmd[0], cmd)
`.trim();

let cachedCapabilities = null;

function probeLandlockSupport() {
  if (process.platform !== "linux") {
    return { supported: false, abi: 0, reason: "non_linux" };
  }
  const nr = LANDLOCK_SYSCALL_NR[process.arch];
  if (!nr) {
    return { supported: false, abi: 0, reason: `unsupported_arch:${process.arch}` };
  }
  try {
    const lsm = readFileSync("/sys/kernel/security/lsm", "utf8");
    if (!lsm.split(",").map((s) => s.trim()).includes("landlock")) {
      return { supported: false, abi: 0, reason: "lsm_disabled" };
    }
  } catch {
    // Some kernels/containers hide /sys/kernel/security/lsm; still probe the syscall directly.
  }
  try {
    const out = execFileSync(
      "python3",
      [
        "-c",
        `import ctypes; libc=ctypes.CDLL("libc.so.6", use_errno=True); print(libc.syscall(${nr.create}, None, 0, 1))`,
      ],
      { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    const abi = Number.parseInt(out, 10);
    if (Number.isInteger(abi) && abi >= 1) {
      return { supported: true, abi, reason: "ok" };
    }
    return { supported: false, abi: 0, reason: `syscall_returned_${out}` };
  } catch (error) {
    return {
      supported: false,
      abi: 0,
      reason: String(error.stderr || error.message || "probe_failed").trim().slice(0, 120),
    };
  }
}

function probeBinary(cmd, args = ["--version"]) {
  try {
    execFileSync(cmd, args, { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch {
    return false;
  }
}

export function probeIsolationCapabilities({ forceRefresh = false } = {}) {
  if (cachedCapabilities && !forceRefresh) return cachedCapabilities;
  const cow = probeCowSupport();
  const landlock = probeLandlockSupport();
  const bwrap = process.platform === "linux" ? probeBinary("bwrap", ["--version"]) : false;
  const apfsClone = process.platform === "darwin";

  let recommendedEngine = "worktree";
  if (cow.supported && landlock.supported) recommendedEngine = "overlayfs-landlock";
  else if (cow.supported) recommendedEngine = "overlayfs";
  else if (bwrap) recommendedEngine = "bwrap-worktree";
  else if (apfsClone) recommendedEngine = "apfs-clone";

  const caps = Object.freeze({
    platform: process.platform,
    arch: process.arch,
    kernel: `${process.platform} ${release()}`,
    overlayfs: cow.supported,
    overlayfsReason: cow.reason,
    landlock: landlock.supported,
    landlockAbi: landlock.abi,
    landlockReason: landlock.reason,
    bwrap,
    apfsClone,
    recommendedEngine,
  });
  cachedCapabilities = caps;
  return caps;
}

function validateLowerDir(lowerDir) {
  if (!lowerDir || typeof lowerDir !== "string" || UNSAFE_OVERLAY_PATH_RE.test(lowerDir)) {
    throw new RangeError("lowerDir must be a valid path without overlay option delimiters (, : NUL CR LF)");
  }
  const st = statSync(lowerDir);
  if (!st.isDirectory()) {
    throw new RangeError("lowerDir must be an existing directory");
  }
  return realpathSync(lowerDir);
}

function resolveExecSpec(command, argv) {
  if (command && typeof command === "string") {
    return ["sh", "-c", command];
  }
  if (Array.isArray(argv) && argv.length > 0) {
    const clean = argv.map(String);
    if (clean.some((arg) => arg.includes("\0"))) {
      throw new RangeError("argv entries must not contain NUL bytes");
    }
    return clean;
  }
  throw new TypeError("command or non-empty argv is required");
}

function buildOverlayInvocation({ lowerDir, upperDir, workDir, mountDir, mountMarker, sandboxTmp, extraRwPaths, execArgv, useLandlock }) {
  for (const dir of [lowerDir, upperDir, workDir, mountDir]) {
    if (UNSAFE_OVERLAY_PATH_RE.test(dir)) {
      throw new RangeError("overlay path contains unsafe option delimiter");
    }
  }
  const mountOpts = `lowerdir=${lowerDir},upperdir=${upperDir},workdir=${workDir}`;
  const wrapper = 'mount -t overlay overlay -o "$1" "$2" && cd "$2" && : > "$3" || exit 125; shift 3; exec "$@"';

  let innerArgv = execArgv;
  if (useLandlock) {
    const nr = LANDLOCK_SYSCALL_NR[process.arch];
    const allowedRw = [mountDir, sandboxTmp, "/dev/null", "/dev/tty", "/dev/zero"];
    for (const p of extraRwPaths ?? []) {
      if (typeof p !== "string" || p.length === 0 || !isAbsolute(p)) continue;
      let resolved;
      try {
        resolved = realpathSync(p);
      } catch {
        continue;
      }
      // Never allow writing to filesystem root, lowerDir, any ancestor containing lowerDir,
      // or any descendant file/directory inside lowerDir (including names starting with "..").
      if (resolved === "/" || resolved === sep) continue;
      const isContainedPath = (base, target) => {
        const rel = relative(base, target);
        return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
      };
      if (isContainedPath(resolved, lowerDir) || isContainedPath(lowerDir, resolved)) continue;
      allowedRw.push(resolved);
    }
    innerArgv = [
      "python3",
      "-c",
      LANDLOCK_LAUNCHER_PY,
      String(nr.create),
      String(nr.add),
      String(nr.restrict),
      JSON.stringify(allowedRw),
      ...execArgv,
    ];
  }

  return {
    cmd: "unshare",
    args: ["-rm", "sh", "-c", wrapper, "_", mountOpts, mountDir, mountMarker, ...innerArgv],
  };
}

function scanSnapshotDiff(baseDir, copyDir) {
  const baseFiles = new Map();
  const copyFiles = new Map();

  function walk(root, relPrefix, outMap) {
    let dirents;
    try {
      dirents = readdirSync(join(root, relPrefix), { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (!relPrefix && dirent.name === ".git") continue;
      const relPath = relPrefix ? posix.join(relPrefix, dirent.name) : dirent.name;
      const absPath = join(root, relPath);
      const st = lstatSync(absPath);
      if (st.isDirectory()) {
        walk(root, relPath, outMap);
      } else if (st.isSymbolicLink()) {
        const target = readlinkSync(absPath);
        const digest = createHash("sha256").update(`L\0${relPath}\0${target}`).digest("hex");
        outMap.set(relPath, { kind: "symlink", target, size: st.size, sha256: digest, mode: 0o120000 });
      } else if (st.isFile()) {
        const bytes = readFileSync(absPath);
        const digest = createHash("sha256").update(bytes).digest("hex");
        outMap.set(relPath, { kind: "file", size: st.size, sha256: digest, mode: st.mode & 0o777 });
      }
    }
  }

  walk(baseDir, "", baseFiles);
  walk(copyDir, "", copyFiles);

  const modified = [];
  const deleted = [];
  const entriesForMerkle = [];

  const allPaths = [...new Set([...baseFiles.keys(), ...copyFiles.keys()])].sort();
  for (const relPath of allPaths) {
    const before = baseFiles.get(relPath);
    const after = copyFiles.get(relPath);
    if (!after && before) {
      deleted.push(relPath);
      entriesForMerkle.push(`D\0${relPath}`);
    } else if (after && (!before || before.sha256 !== after.sha256 || before.mode !== after.mode)) {
      if (after.kind === "symlink") {
        modified.push({ path: relPath, kind: "symlink", target: after.target, size: after.size, sha256: after.sha256 });
        entriesForMerkle.push(`L\0${relPath}\0${after.sha256}`);
      } else {
        modified.push({ path: relPath, kind: "file", size: after.size, sha256: after.sha256 });
        entriesForMerkle.push(`F\0${relPath}\0${after.mode}\0${after.sha256}`);
      }
    }
  }

  const merkleDigest = createHash("sha256").update(entriesForMerkle.join("\n")).digest("hex");
  return { modified, deleted, changedCount: modified.length + deleted.length, merkleDigest };
}

function prepareSandboxLayout(lowerDir, { landlock = "auto", allowFallback = false }) {
  const realLower = validateLowerDir(lowerDir);
  const caps = probeIsolationCapabilities();
  if (landlock === "require" && !caps.landlock) {
    throw Object.assign(new Error(`Landlock unavailable: ${caps.landlockReason}`), {
      code: "ERR_LANDLOCK_UNAVAILABLE",
    });
  }
  if (!caps.overlayfs && !allowFallback) {
    throw Object.assign(new Error(`OverlayFS CoW unavailable: ${caps.overlayfsReason}`), {
      code: "ERR_COW_UNAVAILABLE",
    });
  }
  const useOverlay = caps.overlayfs;
  const useLandlock = useOverlay && landlock !== "off" && caps.landlock;
  return { realLower, caps, useOverlay, useLandlock };
}

export function runInCowSandbox({
  lowerDir,
  command = null,
  argv = null,
  timeoutMs = 30_000,
  env = null,
  landlock = "auto",
  keepUpper = false,
  allowFallback = false,
  extraRwPaths = [],
} = {}) {
  const execArgv = resolveExecSpec(command, argv);
  const { realLower, caps, useOverlay, useLandlock } = prepareSandboxLayout(lowerDir, { landlock, allowFallback });
  const sandboxDir = mkdtempSync(join(tmpdir(), "hstack-v1-sandbox-"));
  let keepOnReturn = false;

  try {
    const totalStart = performance.now();
    const sandboxTmp = join(sandboxDir, "tmp");
    mkdirSync(sandboxTmp, { mode: 0o700 });
    const childEnv = {
      ...process.env,
      ...(env && typeof env === "object" ? env : {}),
      TMPDIR: sandboxTmp,
    };

    if (!useOverlay) {
      const workCopy = join(sandboxDir, "copy");
      if (process.platform === "darwin") {
        try {
          execFileSync("cp", ["-cR", realLower, workCopy], { stdio: "ignore", timeout: 10_000 });
        } catch {
          cpSync(realLower, workCopy, { recursive: true, verbatimSymlinks: true });
        }
      } else {
        cpSync(realLower, workCopy, { recursive: true, verbatimSymlinks: true });
      }
      const execStart = performance.now();
      let stdout = "";
      let stderr = "";
      let exitCode = 0;
      let timedOut = false;
      try {
        stdout = execFileSync(execArgv[0], execArgv.slice(1), {
          cwd: workCopy,
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
          env: childEnv,
        });
      } catch (error) {
        stdout = typeof error.stdout === "string" ? error.stdout : "";
        stderr = typeof error.stderr === "string" ? error.stderr : String(error.message ?? "");
        timedOut = error?.code === "ETIMEDOUT" || error?.killed === true;
        exitCode = timedOut ? 124 : Number.isInteger(error.status) ? error.status : 1;
      }
      const execMs = performance.now() - execStart;
      const scanStart = performance.now();
      const delta = scanSnapshotDiff(realLower, workCopy);
      const scanMs = performance.now() - scanStart;
      const totalMs = performance.now() - totalStart;
      keepOnReturn = Boolean(keepUpper);
      return {
        mode: "copy-fallback",
        landlockEnforced: false,
        landlockAbi: 0,
        exitCode,
        timedOut,
        stdout,
        stderr,
        execMs: Number(execMs.toFixed(3)),
        scanMs: Number(scanMs.toFixed(3)),
        totalMs: Number(totalMs.toFixed(3)),
        delta,
        mountDir: workCopy,
        upperDir: keepOnReturn ? workCopy : null,
        sandboxDir: keepOnReturn ? sandboxDir : null,
      };
    }

    const upperDir = join(sandboxDir, "upper");
    const workDir = join(sandboxDir, "work");
    const mountDir = join(sandboxDir, "mnt");
    const mountMarker = join(sandboxDir, "mount-ok");
    for (const dir of [upperDir, workDir, mountDir]) mkdirSync(dir);

    const inv = buildOverlayInvocation({
      lowerDir: realLower,
      upperDir,
      workDir,
      mountDir,
      mountMarker,
      sandboxTmp,
      extraRwPaths,
      execArgv,
      useLandlock,
    });

    const execStart = performance.now();
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    let timedOut = false;

    try {
      stdout = execFileSync(inv.cmd, inv.args, {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      });
    } catch (error) {
      stdout = typeof error.stdout === "string" ? error.stdout : "";
      stderr = typeof error.stderr === "string" ? error.stderr : String(error.message ?? "");
      timedOut = error?.code === "ETIMEDOUT" || error?.killed === true;
      exitCode = timedOut ? 124 : Number.isInteger(error.status) ? error.status : 1;
      if (!existsSync(mountMarker)) {
        throw new Error(`overlayfs mount failed: ${stderr.trim()}`);
      }
    }

    const execMs = performance.now() - execStart;
    const scanStart = performance.now();
    const delta = scanOverlayUpper(upperDir, { lowerDir: realLower });
    const scanMs = performance.now() - scanStart;
    const totalMs = performance.now() - totalStart;

    keepOnReturn = Boolean(keepUpper);
    return {
      mode: useLandlock ? "overlayfs-landlock" : "overlayfs",
      landlockEnforced: useLandlock,
      landlockAbi: useLandlock ? caps.landlockAbi : 0,
      exitCode,
      timedOut,
      stdout,
      stderr,
      execMs: Number(execMs.toFixed(3)),
      scanMs: Number(scanMs.toFixed(3)),
      totalMs: Number(totalMs.toFixed(3)),
      delta,
      mountDir,
      upperDir: keepOnReturn ? upperDir : null,
      sandboxDir: keepOnReturn ? sandboxDir : null,
    };
  } finally {
    if (!keepOnReturn) {
      rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  }
}

export async function runInCowSandboxAsync({
  lowerDir,
  command = null,
  argv = null,
  timeoutMs = 30_000,
  env = null,
  landlock = "auto",
  keepUpper = false,
  allowFallback = false,
  extraRwPaths = [],
} = {}) {
  const execArgv = resolveExecSpec(command, argv);
  const { realLower, caps, useOverlay, useLandlock } = prepareSandboxLayout(lowerDir, { landlock, allowFallback });
  const sandboxDir = mkdtempSync(join(tmpdir(), "hstack-v1-sandbox-"));
  let keepOnReturn = false;

  try {
    const totalStart = performance.now();
    const sandboxTmp = join(sandboxDir, "tmp");
    mkdirSync(sandboxTmp, { mode: 0o700 });
    const childEnv = {
      ...process.env,
      ...(env && typeof env === "object" ? env : {}),
      TMPDIR: sandboxTmp,
    };

    let spawnCmd;
    let spawnArgs;
    let spawnCwd;
    let upperDir = null;
    let mountDir = null;
    let mountMarker = null;

    if (useOverlay) {
      upperDir = join(sandboxDir, "upper");
      const workDir = join(sandboxDir, "work");
      mountDir = join(sandboxDir, "mnt");
      mountMarker = join(sandboxDir, "mount-ok");
      for (const dir of [upperDir, workDir, mountDir]) mkdirSync(dir);
      const inv = buildOverlayInvocation({
        lowerDir: realLower,
        upperDir,
        workDir,
        mountDir,
        mountMarker,
        sandboxTmp,
        extraRwPaths,
        execArgv,
        useLandlock,
      });
      spawnCmd = inv.cmd;
      spawnArgs = inv.args;
      spawnCwd = undefined;
    } else {
      mountDir = join(sandboxDir, "copy");
      cpSync(realLower, mountDir, { recursive: true, verbatimSymlinks: true });
      spawnCmd = execArgv[0];
      spawnArgs = execArgv.slice(1);
      spawnCwd = mountDir;
    }

    const execStart = performance.now();
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: spawnCwd,
      env: childEnv,
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (buf) => stdoutChunks.push(buf));
    child.stderr.on("data", (buf) => stderrChunks.push(buf));

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") child.kill("SIGKILL");
        }
      }
    }, timeoutMs);

    let exitCode = null;
    let signal = null;
    try {
      [exitCode, signal] = await new Promise((resolvePromise, rejectPromise) => {
        child.once("error", (cause) =>
          rejectPromise(Object.assign(new Error("Could not start sandbox process", { cause }), { code: "ERR_GATE_SPAWN" })),
        );
        child.once("close", (code, sig) => resolvePromise([code, sig]));
      });
    } finally {
      clearTimeout(timer);
    }

    const execMs = performance.now() - execStart;
    const stdoutBuf = Buffer.concat(stdoutChunks);
    const stderrBuf = Buffer.concat(stderrChunks);
    if (useOverlay && !timedOut && exitCode !== 0 && !existsSync(mountMarker)) {
      throw new Error(`overlayfs mount failed: ${stderrBuf.toString("utf8").trim()}`);
    }

    const scanStart = performance.now();
    const delta = useOverlay ? scanOverlayUpper(upperDir, { lowerDir: realLower }) : scanSnapshotDiff(realLower, mountDir);
    const scanMs = performance.now() - scanStart;
    const totalMs = performance.now() - totalStart;

    keepOnReturn = Boolean(keepUpper);
    return {
      mode: useOverlay ? (useLandlock ? "overlayfs-landlock" : "overlayfs") : "copy-fallback",
      landlockEnforced: useLandlock,
      landlockAbi: useLandlock ? caps.landlockAbi : 0,
      exit: exitCode,
      exitCode,
      signal,
      timedOut,
      stdout: stdoutBuf.toString("utf8"),
      stderr: stderrBuf.toString("utf8"),
      stdoutDigest: createHash("sha256").update(stdoutBuf).digest("hex"),
      stderrDigest: createHash("sha256").update(stderrBuf).digest("hex"),
      execMs: Number(execMs.toFixed(3)),
      scanMs: Number(scanMs.toFixed(3)),
      totalMs: Number(totalMs.toFixed(3)),
      delta,
      mountDir,
      upperDir: keepOnReturn ? (upperDir ?? mountDir) : null,
      sandboxDir: keepOnReturn ? sandboxDir : null,
    };
  } finally {
    if (!keepOnReturn) {
      rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  }
}

function assertSafeRelPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.includes("\0") || /[\r\n]/.test(relPath)) {
    throw Object.assign(new Error(`unsafe delta path: ${JSON.stringify(relPath)}`), { code: "ERR_UNSAFE_DELTA_PATH" });
  }
  if (isAbsolute(relPath) || relPath.startsWith("/")) {
    throw Object.assign(new Error(`absolute delta path forbidden: ${relPath}`), { code: "ERR_UNSAFE_DELTA_PATH" });
  }
  const parts = relPath.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.toLowerCase() === ".git") {
      throw Object.assign(new Error(`forbidden path segment in delta: ${relPath}`), { code: "ERR_UNSAFE_DELTA_PATH" });
    }
  }
}

function assertContained(baseReal, candidateAbs, label) {
  const rel = relative(baseReal, candidateAbs);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw Object.assign(new Error(`${label} escapes target workspace: ${candidateAbs}`), { code: "ERR_UNSAFE_DELTA_PATH" });
  }
}

function assertNoSymlinkAncestors(baseReal, relPath) {
  const parts = relPath.split("/");
  let cur = baseReal;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw error;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Object.assign(new Error(`symlink or non-directory ancestor forbidden in target: ${relPath}`), {
        code: "ERR_UNSAFE_DELTA_PATH",
      });
    }
  }
}

export function applyOverlayDelta(upperDir, targetDir, { allowPaths = null, allowSymlinks = false } = {}) {
  const realUpper = realpathSync(upperDir);
  const realTarget = realpathSync(targetDir);
  const delta = scanOverlayUpper(realUpper, { lowerDir: realTarget });
  const scopes = Array.isArray(allowPaths) ? allowPaths : null;

  const checkAllowed = (relPath) => {
    assertSafeRelPath(relPath);
    if (scopes && !scopes.some((scope) => covers(scope, relPath))) {
      throw Object.assign(new Error(`delta path outside allowPaths: ${relPath}`), { code: "ERR_SCOPE_VIOLATION" });
    }
    assertNoSymlinkAncestors(realTarget, relPath);
  };

  // Validate the entire delta up front (including target ancestor symlinks and existing directory collisions)
  // so any violation fails closed before mutating targetDir.
  for (const relPath of delta.deleted) {
    checkAllowed(relPath);
    const dstAbs = resolve(realTarget, relPath);
    assertContained(realTarget, dstAbs, "delete target");
    if (existsSync(dstAbs)) {
      const dstStat = lstatSync(dstAbs);
      if (dstStat.isDirectory()) {
        throw Object.assign(new Error(`refusing to delete directory via file whiteout: ${relPath}`), {
          code: "ERR_UNSAFE_DELTA_PATH",
        });
      }
      const realParent = realpathSync(dirname(dstAbs));
      if (realParent !== realTarget) assertContained(realTarget, realParent, "delete parent");
    }
  }
  for (const entry of delta.modified) {
    checkAllowed(entry.path);
    const dstAbs = resolve(realTarget, entry.path);
    assertContained(realTarget, dstAbs, "destination");
    try {
      const existing = lstatSync(dstAbs);
      if (existing.isDirectory()) {
        throw Object.assign(new Error(`cannot overwrite directory with file: ${entry.path}`), {
          code: "ERR_UNSAFE_DELTA_PATH",
        });
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (entry.kind === "symlink") {
      if (!allowSymlinks) {
        throw Object.assign(new Error(`symlink forbidden in overlay delta: ${entry.path}`), { code: "ERR_SCOPE_VIOLATION" });
      }
      const normalized = posix.normalize(posix.join(posix.dirname(entry.path), entry.target));
      if (posix.isAbsolute(entry.target) || normalized === ".." || normalized.startsWith("../") || entry.target.split("/").some((p) => p.toLowerCase() === ".git")) {
        throw Object.assign(new Error(`unsafe symlink target in overlay delta: ${entry.path}`), { code: "ERR_UNSAFE_DELTA_PATH" });
      }
    }
  }

  const applied = { written: [], deleted: [] };

  for (const entry of delta.modified) {
    const srcAbs = resolve(realUpper, entry.path);
    const dstAbs = resolve(realTarget, entry.path);
    assertContained(realUpper, srcAbs, "source");
    assertContained(realTarget, dstAbs, "destination");
    const dstParent = dirname(dstAbs);
    mkdirSync(dstParent, { recursive: true });
    // Ensure no existing symlink along dstParent escapes realTarget.
    const realDstParent = realpathSync(dstParent);
    if (realDstParent !== realTarget) assertContained(realTarget, realDstParent, "parent");

    const tmpDst = join(realDstParent, `.hstack-delta-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    try {
      if (entry.kind === "symlink") {
        symlinkSync(entry.target, tmpDst);
      } else {
        const srcStat = lstatSync(srcAbs);
        const bytes = readFileSync(srcAbs);
        writeFileSync(tmpDst, bytes, { flag: "wx", mode: srcStat.mode & 0o777 });
        chmodSync(tmpDst, srcStat.mode & 0o777);
      }
      renameSync(tmpDst, dstAbs);
      applied.written.push(entry.path);
    } catch (error) {
      try { unlinkSync(tmpDst); } catch {}
      throw error;
    }
  }

  for (const relPath of delta.deleted) {
    const dstAbs = resolve(realTarget, relPath);
    assertContained(realTarget, dstAbs, "delete target");
    assertNoSymlinkAncestors(realTarget, relPath);
    if (existsSync(dstAbs)) {
      const realParent = realpathSync(dirname(dstAbs));
      if (realParent !== realTarget) assertContained(realTarget, realParent, "delete parent");
      rmSync(dstAbs, { force: true });
      applied.deleted.push(relPath);
    }
  }

  return { ...applied, merkleDigest: delta.merkleDigest, changedCount: delta.changedCount };
}
