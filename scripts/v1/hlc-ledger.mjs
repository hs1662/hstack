// hstack v1.0 DR-01 Core: Hybrid Logical Clock (HLC), O(delta) incremental JSONL cursor,
// and Linux unprivileged OverlayFS Copy-on-Write sandbox with direct upperdir Merkle diff.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { release, tmpdir } from "node:os";
import { join, posix } from "node:path";

const SAFE_NODE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const PREFIX_HASH_BYTES = 512;
const TAIL_HASH_BYTES = 256;
const MAX_HLC_PT = 0xffffffffffff;
const MAX_HLC_LC = 0xffffff;
const UNSAFE_OVERLAY_PATH_RE = /[,:\0\r\n]/;

function readFileRangeHash(fd, offset, len) {
  if (len <= 0) return "";
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return createHash("sha256").update(buf.subarray(0, got)).digest("hex");
}

function readFilePrefixHash(fd, fileSize) {
  return readFileRangeHash(fd, 0, Math.min(fileSize, PREFIX_HASH_BYTES));
}

function assertBoundedInt(value, name, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${name} must be an integer in [0, ${max}]`);
  }
}

function assertWallMs(wallMs) {
  if (typeof wallMs !== "number" || !Number.isFinite(wallMs) || wallMs < 0) {
    throw new RangeError("wallMs must be a finite non-negative number");
  }
  const truncated = Math.trunc(wallMs);
  assertBoundedInt(truncated, "wallMs", MAX_HLC_PT);
  return truncated;
}

export function createHlc(nodeId = "main", nowMs = () => Date.now()) {
  if (typeof nodeId !== "string" || !SAFE_NODE_RE.test(nodeId)) {
    throw new RangeError("nodeId must match /^[A-Za-z0-9._-]{1,64}$/");
  }
  const initialPt = typeof nowMs === "function" ? assertWallMs(nowMs()) : 0;
  return { pt: initialPt, lc: 0, node: nodeId };
}

export function tickHlc(state, wallMs = Date.now()) {
  const ptPrev = state.pt;
  const wall = assertWallMs(wallMs);
  const pt = Math.max(ptPrev, wall);
  const lc = pt === ptPrev ? state.lc + 1 : 0;
  assertBoundedInt(lc, "lc", MAX_HLC_LC);
  return { pt, lc, node: state.node };
}

// Kulkarni-Demirbas HLC merge rule: monotonic physical upper bound + logical tie-break.
export function receiveHlc(state, remote, wallMs = Date.now()) {
  const wall = assertWallMs(wallMs);
  assertBoundedInt(remote?.pt, "remote.pt", MAX_HLC_PT);
  assertBoundedInt(remote?.lc, "remote.lc", MAX_HLC_LC);
  const pt = Math.max(state.pt, remote.pt, wall);
  let lc;
  if (pt === state.pt && pt === remote.pt) {
    lc = Math.max(state.lc, remote.lc) + 1;
  } else if (pt === state.pt) {
    lc = state.lc + 1;
  } else if (pt === remote.pt) {
    lc = remote.lc + 1;
  } else {
    lc = 0;
  }
  assertBoundedInt(lc, "lc", MAX_HLC_LC);
  return { pt, lc, node: state.node };
}

export function compareHlc(a, b) {
  if (a.pt !== b.pt) return a.pt < b.pt ? -1 : 1;
  if (a.lc !== b.lc) return a.lc < b.lc ? -1 : 1;
  if (a.node !== b.node) return a.node < b.node ? -1 : 1;
  return 0;
}

export function formatHlc(ts) {
  assertBoundedInt(ts.pt, "pt", MAX_HLC_PT);
  assertBoundedInt(ts.lc, "lc", MAX_HLC_LC);
  if (typeof ts.node !== "string" || !SAFE_NODE_RE.test(ts.node)) {
    throw new RangeError("invalid HLC node");
  }
  const ptHex = ts.pt.toString(16).padStart(12, "0");
  const lcHex = ts.lc.toString(16).padStart(6, "0");
  return `${ptHex}-${lcHex}-${ts.node}`;
}

export function parseHlc(str) {
  const match = /^([0-9a-f]{12})-([0-9a-f]{6})-([A-Za-z0-9._-]{1,64})$/.exec(str);
  if (!match) throw new RangeError(`invalid HLC string: ${str}`);
  return {
    pt: Number.parseInt(match[1], 16),
    lc: Number.parseInt(match[2], 16),
    node: match[3],
  };
}

// O(delta) JSONL byte-offset reader: only reads newly appended complete lines since cursor.offset.
// Detects inode rotation, device change, truncation, and same-inode in-place prefix/tail rewrites.
export function readIncrementalJsonl(filePath, cursorState = null, options = {}) {
  const prev = cursorState ?? {
    offset: 0,
    inode: null,
    dev: null,
    prefixHash: null,
    prefixLen: 0,
    tailHash: null,
    tailLen: 0,
    lineCount: 0,
  };
  const maxGenericLineBytes =
    typeof options?.maxGenericLineBytes === "number" && options.maxGenericLineBytes > 0
      ? options.maxGenericLineBytes
      : Infinity;
  const keepGenericNeedle =
    typeof options?.keepGenericNeedle === "string" && options.keepGenericNeedle.length > 0
      ? options.keepGenericNeedle.toLowerCase()
      : null;
  const maxDeltaBytes =
    typeof options?.maxDeltaBytes === "number" && options.maxDeltaBytes > 0
      ? options.maxDeltaBytes
      : 8 * 1024 * 1024;
  let fd;
  try {
    fd = openSync(filePath, "r");
  } catch (error) {
    if (error.code === "ENOENT") {
      return {
        records: [],
        cursor: {
          offset: 0,
          inode: null,
          dev: null,
          prefixHash: null,
          prefixLen: 0,
          tailHash: null,
          tailLen: 0,
          lineCount: 0,
        },
        bytesRead: 0,
        reset: prev.offset > 0,
      };
    }
    throw error;
  }

  let currentInode = null;
  let currentDev = null;
  let currentPrefixLen = 0;
  let currentPrefixHash = "";
  let totalRead = 0;
  let slice = Buffer.alloc(0);
  let reset = false;
  let startOffset = 0;
  let lineCount = 0;
  let nextTailHash = "";
  let nextTailLen = 0;

  try {
    const st = fstatSync(fd);
    currentInode = Number(st.ino);
    currentDev = Number(st.dev);
    currentPrefixLen = Math.min(st.size, PREFIX_HASH_BYTES);
    currentPrefixHash = readFilePrefixHash(fd, st.size);
    const prevPrefixLen = Number.isInteger(prev.prefixLen) ? prev.prefixLen : 0;
    let prefixMismatch = false;
    if (prev.offset > 0 && typeof prev.prefixHash === "string" && prev.prefixHash.length > 0 && prevPrefixLen > 0) {
      const checkHash = prevPrefixLen === currentPrefixLen
        ? currentPrefixHash
        : readFilePrefixHash(fd, Math.min(st.size, prevPrefixLen));
      prefixMismatch = checkHash !== prev.prefixHash;
    }
    let tailMismatch = false;
    const prevTailLen = Number.isInteger(prev.tailLen) ? prev.tailLen : 0;
    if (
      !prefixMismatch &&
      prev.offset > 0 &&
      st.size >= prev.offset &&
      typeof prev.tailHash === "string" &&
      prev.tailHash.length > 0 &&
      prevTailLen > 0
    ) {
      const checkTailHash = readFileRangeHash(fd, Math.max(0, prev.offset - prevTailLen), prevTailLen);
      tailMismatch = checkTailHash !== prev.tailHash;
    }
    const devMismatch = prev.dev !== null && prev.dev !== undefined && prev.dev !== currentDev;
    reset =
      (prev.inode !== null && prev.inode !== currentInode) ||
      devMismatch ||
      st.size < prev.offset ||
      prefixMismatch ||
      tailMismatch;
    startOffset = reset ? 0 : prev.offset;
    lineCount = reset ? 0 : prev.lineCount;

    const deltaBytes = st.size - startOffset;
    if (deltaBytes > maxDeltaBytes) {
      return {
        records: [],
        cursor: prev,
        bytesRead: 0,
        reset,
        overflow: true,
      };
    }
    if (deltaBytes <= 0) {
      nextTailLen = Math.min(startOffset, TAIL_HASH_BYTES);
      nextTailHash = nextTailLen > 0 ? readFileRangeHash(fd, startOffset - nextTailLen, nextTailLen) : "";
      return {
        records: [],
        cursor: {
          offset: startOffset,
          inode: currentInode,
          dev: currentDev,
          prefixHash: currentPrefixHash,
          prefixLen: currentPrefixLen,
          tailHash: nextTailHash,
          tailLen: nextTailLen,
          lineCount,
        },
        bytesRead: 0,
        reset,
      };
    }

    const buf = Buffer.allocUnsafe(deltaBytes);
    while (totalRead < deltaBytes) {
      const n = readSync(
        fd,
        buf,
        totalRead,
        Math.min(DEFAULT_CHUNK_BYTES, deltaBytes - totalRead),
        startOffset + totalRead,
      );
      if (n <= 0) break;
      totalRead += n;
    }
    slice = totalRead === deltaBytes ? buf : buf.subarray(0, totalRead);

    const lastNewline = slice.lastIndexOf(0x0a);
    let consumedBytes = lastNewline >= 0 ? lastNewline + 1 : 0;
    const records = [];

    const tryPushLine = (lineBuf) => {
      if (lineBuf.length === 0) return true;
      if (maxGenericLineBytes < Infinity && lineBuf.length > 256) {
        const headText = lineBuf.subarray(0, Math.min(lineBuf.length, 256)).toString("utf8");
        if (/"type"\s*:\s*"GENERIC"/.test(headText)) {
          if (lineBuf.length > maxGenericLineBytes) {
            records.push({ type: "GENERIC", __skippedGeneric: true });
            lineCount += 1;
            return true;
          }
          if (keepGenericNeedle !== null) {
            const lower = lineBuf.toString("utf8").toLowerCase();
            if (!lower.includes(keepGenericNeedle)) {
              records.push({ type: "GENERIC", __skippedGeneric: true });
              lineCount += 1;
              return true;
            }
          }
        }
      }
      const trimmed = lineBuf.toString("utf8").replace(/^\uFEFF/, "").trim();
      if (!trimmed) return true;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          records.push(parsed);
          lineCount += 1;
          return true;
        }
      } catch {
        return false;
      }
      return false;
    };

    if (lastNewline >= 0) {
      let lineStart = 0;
      for (let i = 0; i <= lastNewline; i += 1) {
        if (slice[i] === 0x0a) {
          tryPushLine(slice.subarray(lineStart, i));
          lineStart = i + 1;
        }
      }
    }

    // Accept a complete trailing JSON object even when the file ends without a trailing newline,
    // while leaving incomplete streaming lines unconsumed so the next read picks them up.
    if (consumedBytes < slice.length) {
      const trailing = slice.subarray(consumedBytes);
      const trimmedTail = trailing.toString("utf8").replace(/^\uFEFF/, "").trim();
      if (trimmedTail.startsWith("{") && trimmedTail.endsWith("}")) {
        if (tryPushLine(trailing)) {
          consumedBytes = slice.length;
        }
      }
    }

    const nextOffset = startOffset + consumedBytes;
    nextTailLen = Math.min(nextOffset, TAIL_HASH_BYTES);
    nextTailHash = nextTailLen > 0 ? readFileRangeHash(fd, nextOffset - nextTailLen, nextTailLen) : "";

    return {
      records,
      cursor: {
        offset: nextOffset,
        inode: currentInode,
        dev: currentDev,
        prefixHash: currentPrefixHash,
        prefixLen: currentPrefixLen,
        tailHash: nextTailHash,
        tailLen: nextTailLen,
        lineCount,
      },
      bytesRead: consumedBytes,
      reset,
    };
  } finally {
    closeSync(fd);
  }
}

// Scans only the OverlayFS upperdir: O(delta_changed) instead of O(total_repo_files).
// When lowerDir is supplied (or xattr marks an opaque dir), detects replaced directories so deletions are preserved.
export function scanOverlayUpper(upperDir, { lowerDir = null } = {}) {
  const modified = [];
  const deleted = [];
  const entriesForMerkle = [];

  function isOpaqueDir(absPath) {
    if (process.platform !== "linux") return false;
    try {
      const out = execFileSync(
        "python3",
        [
          "-c",
          "import os, sys\np = sys.argv[1]\nfor k in ('trusted.overlay.opaque', 'user.overlay.opaque'):\n    try:\n        if os.getxattr(p, k).strip() == b'y':\n            sys.stdout.write('y'); sys.exit(0)\n    except OSError:\n        pass",
          absPath,
        ],
        {
          encoding: "utf8",
          timeout: 1500,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      return out.trim() === "y";
    } catch {
      return false;
    }
  }

  function collectLowerDeleted(lowerSubDir, upperSubDir, relPrefix) {
    let lowerEntries;
    try {
      lowerEntries = readdirSync(lowerSubDir, { withFileTypes: true });
    } catch {
      return;
    }
    lowerEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let upperMap = new Map();
    if (upperSubDir) {
      try {
        for (const ue of readdirSync(upperSubDir, { withFileTypes: true })) {
          upperMap.set(ue.name, ue);
        }
      } catch {
      }
    }
    for (const entry of lowerEntries) {
      const rel = relPrefix ? posix.join(relPrefix, entry.name) : entry.name;
      const lowerChild = join(lowerSubDir, entry.name);
      const upperEntry = upperMap.get(entry.name);
      const upperChild = upperEntry ? join(upperSubDir, entry.name) : null;
      if (entry.isDirectory()) {
        // Recurse so deleted contains only leaf files/symlinks, never directory paths.
        collectLowerDeleted(lowerChild, upperEntry?.isDirectory() ? upperChild : null, rel);
        continue;
      }
      if (upperEntry && !upperEntry.isDirectory()) {
        continue;
      }
      deleted.push(rel);
      entriesForMerkle.push(`D\0${rel}`);
    }
  }

  function walk(absDir, relPrefix) {
    let dirents;
    try {
      dirents = readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    if (relPrefix && lowerDir && isOpaqueDir(absDir)) {
      collectLowerDeleted(join(lowerDir, relPrefix), absDir, relPrefix);
    }

    for (const dirent of dirents) {
      const absPath = join(absDir, dirent.name);
      const relPath = relPrefix ? posix.join(relPrefix, dirent.name) : dirent.name;
      const st = lstatSync(absPath);

      // Kernel OverlayFS marks deletions in upperdir as 0/0 character device whiteouts.
      if (st.isCharacterDevice() && st.rdev === 0) {
        deleted.push(relPath);
        entriesForMerkle.push(`D\0${relPath}`);
        continue;
      }
      if (st.isDirectory()) {
        walk(absPath, relPath);
        continue;
      }
      if (st.isSymbolicLink()) {
        const target = readlinkSync(absPath);
        const digest = createHash("sha256").update(`L\0${relPath}\0${target}`).digest("hex");
        modified.push({ path: relPath, kind: "symlink", target, size: st.size, sha256: digest });
        entriesForMerkle.push(`L\0${relPath}\0${digest}`);
        continue;
      }
      if (st.isFile()) {
        const content = readFileSync(absPath);
        const digest = createHash("sha256").update(content).digest("hex");
        modified.push({ path: relPath, kind: "file", size: st.size, sha256: digest });
        entriesForMerkle.push(`F\0${relPath}\0${st.mode & 0o777}\0${digest}`);
      }
    }
  }

  walk(upperDir, "");
  const merkleDigest = createHash("sha256")
    .update(entriesForMerkle.join("\n"))
    .digest("hex");

  return {
    modified,
    deleted,
    changedCount: modified.length + deleted.length,
    merkleDigest,
  };
}

function shellQuote(arg) {
  return `'${String(arg).replaceAll("'", "'\\''")}'`;
}

export function probeCowSupport() {
  if (process.platform !== "linux") {
    return { supported: false, kernel: `${process.platform} ${release()}`, reason: "non_linux" };
  }
  const probeDir = mkdtempSync(join(tmpdir(), "hstack-v1-cow-probe-"));
  try {
    const lower = join(probeDir, "l");
    const upper = join(probeDir, "u");
    const work = join(probeDir, "w");
    const mnt = join(probeDir, "m");
    for (const dir of [lower, upper, work, mnt]) mkdirSync(dir);
    const script = `mount -t overlay overlay -o lowerdir=${shellQuote(lower)},upperdir=${shellQuote(upper)},workdir=${shellQuote(work)} ${shellQuote(mnt)}`;
    execFileSync("unshare", ["-rm", "sh", "-c", script], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { supported: true, kernel: `linux ${release()}`, reason: "ok" };
  } catch (error) {
    return {
      supported: false,
      kernel: `linux ${release()}`,
      reason: String(error.stderr || error.message || "probe_failed").trim().slice(0, 160),
    };
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

export function runInCowOverlay({
  lowerDir,
  command = null,
  argv = null,
  timeoutMs = 30_000,
  keepUpper = false,
  env = null,
} = {}) {
  if (!lowerDir || typeof lowerDir !== "string" || UNSAFE_OVERLAY_PATH_RE.test(lowerDir)) {
    throw new RangeError("lowerDir must be a valid path without overlay option delimiters (, : NUL CR LF)");
  }
  if (!statSync(lowerDir).isDirectory()) {
    throw new RangeError("lowerDir must be an existing directory");
  }
  if (!command && (!Array.isArray(argv) || argv.length === 0)) {
    throw new TypeError("command or non-empty argv is required");
  }

  const sandboxDir = mkdtempSync(join(tmpdir(), "hstack-v1-cow-"));
  let keepOnReturn = false;
  try {
    const upperDir = join(sandboxDir, "upper");
    const workDir = join(sandboxDir, "work");
    const mountDir = join(sandboxDir, "mnt");
    const mountMarker = join(sandboxDir, "mount-ok");
    for (const dir of [upperDir, workDir, mountDir]) {
      if (UNSAFE_OVERLAY_PATH_RE.test(dir)) {
        throw new RangeError("temporary sandbox path contains unsafe overlay option delimiter");
      }
      mkdirSync(dir);
    }

    const mountOpts = `lowerdir=${lowerDir},upperdir=${upperDir},workdir=${workDir}`;
    // Keep mount strictly separate from inner command via positional args and a host-visible marker file
    // so an inner command returning exit code 125 is never misclassified as a mount failure.
    const wrapper = command
      ? 'mount -t overlay overlay -o "$1" "$2" && cd "$2" && : > "$3" || exit 125; shift 3; exec sh -c "$1"'
      : 'mount -t overlay overlay -o "$1" "$2" && cd "$2" && : > "$3" || exit 125; shift 3; exec "$@"';
    const unshareArgs = command
      ? ["-rm", "sh", "-c", wrapper, "_", mountOpts, mountDir, mountMarker, command]
      : ["-rm", "sh", "-c", wrapper, "_", mountOpts, mountDir, mountMarker, ...argv.map(String)];
    const childEnv = env && typeof env === "object" ? { ...process.env, ...env } : process.env;

    const startedAt = performance.now();
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    let timedOut = false;

    try {
      stdout = execFileSync("unshare", unshareArgs, {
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

    const execMs = performance.now() - startedAt;
    const scanStart = performance.now();
    const delta = scanOverlayUpper(upperDir, { lowerDir });
    const scanMs = performance.now() - scanStart;

    keepOnReturn = Boolean(keepUpper);
    return {
      exitCode,
      timedOut,
      stdout,
      stderr,
      execMs: Number(execMs.toFixed(3)),
      scanMs: Number(scanMs.toFixed(3)),
      delta,
      mountDir,
      upperDir: keepOnReturn ? upperDir : null,
      sandboxDir: keepOnReturn ? sandboxDir : null,
    };
  } finally {
    if (!keepOnReturn) {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  }
}
