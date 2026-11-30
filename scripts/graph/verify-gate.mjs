import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { runInCowSandboxAsync } from "../v1/cow-sandbox.mjs";

const VALID_ISOLATION = new Set(["none", "cow", "cow-landlock", "cow-auto"]);
const MAX_TELEMETRY_TAIL_BYTES = 32 * 1024;

function extractFailureTelemetry(text) {
  if (typeof text !== "string" || text.length === 0) return {};
  let failingAssertions = null;
  const tapFail = /^#\s*fail\s+(\d+)\b/im.exec(text);
  if (tapFail) {
    failingAssertions = Number.parseInt(tapFail[1], 10);
  } else {
    const pytestFail = /\b(\d+)\s+failed\b/i.exec(text);
    if (pytestFail) {
      failingAssertions = Number.parseInt(pytestFail[1], 10);
    } else {
      const notOkCount = (text.match(/^not ok\s+\d+/gm) ?? []).length;
      if (notOkCount > 0) failingAssertions = notOkCount;
    }
  }
  const sigSet = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /\b((?:Assertion|Type|Range|Reference|Syntax|URI|Eval)?Error(?:\s*\[[^\]]+\])?:\s*[^\r\n]{1,120})/.exec(line);
    if (m) sigSet.add(m[1].trim());
    if (sigSet.size >= 16) break;
  }
  const errorSignatures = [...sigSet].sort();
  return {
    ...(Number.isFinite(failingAssertions) ? { failingAssertions } : {}),
    ...(errorSignatures.length > 0 ? { errorSignatures } : {}),
  };
}

// The host chooses argv at admission. Never interpret a command in a worker receipt.
export async function measureGate({ argv, cwd, subjectDigest, env = process.env, timeoutMs = 30_000, isolation = "none" }) {
  if (!Array.isArray(argv) || !argv.length || !argv.every(v => typeof v === "string" && !v.includes("\0")) ||
      !argv[0] || !/^[0-9a-f]{64}$/.test(subjectDigest) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
      !VALID_ISOLATION.has(isolation)) {
    throw Object.assign(new Error("Invalid host verifier policy"), { code: "ERR_GATE_POLICY" });
  }
  const started = performance.now();
  const envDigest = createHash("sha256").update(JSON.stringify(Object.keys(env).sort().map(key => [key, env[key]]))).digest("hex");
  if (isolation !== "none") {
    // cow and cow-landlock fail closed when kernel isolation is unavailable; cow-auto explicitly opts into fallback.
    const res = await runInCowSandboxAsync({
      lowerDir: cwd,
      argv,
      env,
      timeoutMs,
      landlock: isolation === "cow-landlock" ? "require" : isolation === "cow-auto" ? "auto" : "off",
      allowFallback: isolation === "cow-auto",
    });
    const cowTelemetry = res.exitCode !== 0 ? extractFailureTelemetry(`${res.stdout ?? ""}\n${res.stderr ?? ""}`) : {};
    return {
      argv: [...argv], envDigest, subjectDigest, exit: res.exit, exitCode: res.exitCode,
      signal: res.signal, timedOut: res.timedOut, durationMs: Math.round(performance.now() - started),
      stdoutDigest: res.stdoutDigest, stderrDigest: res.stderrDigest,
      ...cowTelemetry,
      isolation: {
        mode: res.mode,
        landlockEnforced: res.landlockEnforced,
        landlockAbi: res.landlockAbi,
        scanMs: res.scanMs,
        changedCount: res.delta.changedCount,
        merkleDigest: res.delta.merkleDigest,
      },
    };
  }
  const stdout = createHash("sha256"), stderr = createHash("sha256");
  let tailBuf = Buffer.alloc(0);
  const captureTail = bytes => {
    if (!bytes || bytes.length === 0) return;
    if (bytes.length >= MAX_TELEMETRY_TAIL_BYTES) {
      tailBuf = Buffer.from(bytes.subarray(bytes.length - MAX_TELEMETRY_TAIL_BYTES));
      return;
    }
    const combined = tailBuf.length > 0 ? Buffer.concat([tailBuf, bytes]) : Buffer.from(bytes);
    tailBuf = combined.length > MAX_TELEMETRY_TAIL_BYTES
      ? combined.subarray(combined.length - MAX_TELEMETRY_TAIL_BYTES)
      : combined;
  };
  const child = spawn(argv[0], argv.slice(1), { env, cwd, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", bytes => { stdout.update(bytes); captureTail(bytes); });
  child.stderr.on("data", bytes => { stderr.update(bytes); captureTail(bytes); });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // Kill the verifier's POSIX group: a grandchild holding a pipe must not defeat the timeout.
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") child.kill("SIGKILL"); }
    }
  }, timeoutMs);
  try {
    const [exit, signal] = await new Promise((resolve, reject) => {
      child.once("error", cause => reject(Object.assign(new Error("Could not start host verifier", { cause }), { code: "ERR_GATE_SPAWN" })));
      child.once("close", (code, sig) => resolve([code, sig]));
    });
    const telemetry = exit !== 0 && tailBuf.length > 0 ? extractFailureTelemetry(tailBuf.toString("utf8")) : {};
    return { argv: [...argv], envDigest, subjectDigest, exit, exitCode: exit, signal, timedOut,
      durationMs: Math.round(performance.now() - started), stdoutDigest: stdout.digest("hex"), stderrDigest: stderr.digest("hex"),
      ...telemetry };
  } finally {
    clearTimeout(timer);
  }
}
