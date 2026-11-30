// Cross-subscription audit. The shell hook measures the call; this process never writes hook evidence.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { gitOk } from "../graph/git.mjs";
import { AUDITOR_AGENT_NAME, AUDITOR_SESSION_MARKER, AUDIT_PASS_TAG, AUDIT_REJECT_TAG } from "../governance/constants.mjs";
import { readSessionState, withSessionLock } from "../governance/handoff-store.mjs";
import { detectHost, resolveHostPaths } from "../host/host-adapter.mjs";
import { changedPaths, judgeReceipt, treeOid } from "./receipt.mjs";
import { latestPlan, planDir, readPlan, readRuns, safeSegment } from "./runs.mjs";

const BODY_LIMIT = 64 * 1024;
const DEFAULT_TIMEOUT = 180_000;
const KEY = "hstack:cross-audit";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const skipped = reason => ({ status: "skipped", reason }); // Never published as audit evidence.
const failure = code => ({ status: "error", code, body: "", bodyTruncated: false });
const recursion = env => Number(env.HSTACK_CROSS_AUDIT_DEPTH) >= 1;

function auditorFor(mode, host) {
  if (mode === "claude" || mode === "agy") return mode;
  if (mode !== "auto") return null;
  return host === "claude-code" ? "agy" : host === "antigravity" ? "claude" : null;
}

function auditEnv(source) {
  const child = Object.create(null);
  for (const key of Object.keys(source)) {
    if (/^(?:PATH|HOME|LANG|TERM|TMPDIR|LC_.*|XDG_.*)$/.test(key)) child[key] = source[key];
  }
  child.HSTACK_CROSS_AUDIT_DEPTH = "1";
  return child;
}

function writeJson(path, record) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

// The shell gets no hook payload. Use the open start, not the newest plan in the workspace:
// concurrent sessions may share a repository. An ambiguous call cannot spend either session's budget.
function currentPlan(dataDir, root) {
  const dir = join(dataDir, "ham", "plans");
  let dirs;
  try { dirs = readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  let found = null;
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const plan = latestPlan(dataDir, entry.name);
    if (plan?.root !== root || safeSegment(plan.conversationKey) !== entry.name) continue;
    const snapshot = readSessionState(plan.conversationKey, dataDir)?.turnSnapshot;
    if (snapshot && (snapshot.turnStartStepIndex === null ? plan.turnStartStepIndex <= snapshot.afterStepIndex :
      plan.turnStartStepIndex !== snapshot.turnStartStepIndex)) continue;
    const runs = readRuns(dataDir, plan.conversationKey).filter(r => r.planId === plan.planId);
    const ended = new Set(runs.filter(r => r.kind === "oracle_end").map(r => r.startLine));
    const open = runs.filter(r => r.kind === "oracle_start" && r.oracleKeys?.includes(KEY) && !ended.has(r.line));
    if (!open.length) continue;
    if (found || open.length !== 1) return null;
    found = plan;
  }
  return found;
}

const attempted = plan => (plan.crossAuditAttempts ?? 0) !== 0;
function eligible(plan, tree) {
  if (plan.tier === 2 || plan.tier === 3) return true;
  if (plan.tier !== 1 || !plan.baseTree) return false;
  // The receipt, not a declared tier or a model report, owns the two-code-file promotion rule.
  const changed = changedPaths(plan.root, plan.baseTree, tree);
  return judgeReceipt({ plan, runs: [], changed, digests: {}, tree }).tier.observed >= 2;
}

function reserve(dataDir, plan, tree, resultPath) {
  const { conversationKey, turnStartStepIndex: turn } = plan;
  const path = join(planDir(dataDir, conversationKey), `${turn}.json`);
  return withSessionLock(path, () => {
    const current = readPlan(dataDir, conversationKey, turn);
    if (!current || current.planId !== plan.planId || current.root !== plan.root || current.conversationKey !== conversationKey ||
        current.turnStartStepIndex !== turn || attempted(current) || existsSync(resultPath) || !eligible(current, tree)) return null;
    // Count attempts, not successes. A timeout, failed spawn or crash must not buy another invocation.
    writeJson(path, { ...current, crossAuditAttempts: 1 });
    return current;
  });
}

function makeBrief(path, plan, tree) {
  let extra = "";
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > BODY_LIMIT) throw new Error("감사 브리프는 64 KiB 이하의 일반 파일이어야 합니다.");
    extra = readFileSync(fd, "utf8");
  } catch (err) { if (err.code !== "ENOENT") throw err; }
  finally { if (fd !== undefined) closeSync(fd); }
  return [AUDITOR_SESSION_MARKER, "현재 디렉터리의 사본만 읽고 변경을 독립 감사하세요. 파일은 수정하지 마세요.",
    `계획: ${plan.planId}, 대상 트리: ${tree}`, `목표와 범위: ${JSON.stringify(plan.quark ?? {})}`, extra,
    `마지막 줄에 ${AUDIT_PASS_TAG} 또는 ${AUDIT_REJECT_TAG} 하나만 적으세요.`].join("\n");
}

// The JSON transport also carries usage and metadata. Never interpret a tag in those fields or stderr.
function verdict(stdout, stderr, exit) {
  let text = stdout, diagnostic = stderr, failed = exit !== 0;
  try {
    const json = JSON.parse(stdout);
    text = typeof json?.result === "string" ? json.result : typeof json?.response === "string" ? json.response : "";
    if (json?.finished_reason === "print_timeout") return failure("timeout");
    failed ||= json?.is_error === true || (json?.status != null && json.status !== "SUCCESS") || Boolean(json?.finished_reason);
    if (typeof json?.error === "string") diagnostic += `\n${json.error}`;
  } catch { /* Plain text is also a supported response. */ }
  const trimmed = text.trimEnd();
  const last = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trim();
  const status = !failed && last === AUDIT_PASS_TAG ? "pass" : !failed && last === AUDIT_REJECT_TAG ? "reject" : "error";
  const loginError = /not (?:logged|signed) in|(?:authentication|login|sign[- ]in) required|unauthenticated|please (?:run \/login|log in|sign in)|로그인(?:이)? 필요/i;
  const code = status !== "error" ? null : loginError.test(`${diagnostic}\n${text}`) ? "not_logged_in" : "no_verdict";
  const bytes = Buffer.from(text || diagnostic.trim());
  const bodyTruncated = bytes.length > BODY_LIMIT;
  const body = bodyTruncated ? new StringDecoder("utf8").write(bytes.subarray(0, BODY_LIMIT)) : bytes.toString("utf8");
  return { status, code, body, bodyTruncated };
}

// A separate wire limit bounds heap use for malformed/unbounded JSON. Drain both pipes even on overflow.
function capture(stream, limit) {
  const chunks = [];
  let size = 0;
  stream.on("data", bytes => {
    if (size < limit) chunks.push(bytes.subarray(0, limit - size));
    size += bytes.length;
  });
  return { text: () => Buffer.concat(chunks).toString("utf8"), overflow: () => size > limit };
}

async function invoke(bin, argv, cwd, env, input, timeoutMs) {
  const child = spawn(bin, argv, { cwd, env, shell: false, detached: true, stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] });
  const out = capture(child.stdout, 16 * 1024 * 1024), err = capture(child.stderr, BODY_LIMIT);
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve); // exit is too early: a grandchild may still hold a pipe.
  });
  if (child.stdin) {
    child.stdin.on("error", () => {}); // A failed exec or early exit can close the pipe before it reads the brief.
    child.stdin.end(input);
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") child.kill("SIGKILL"); }
    }
  }, timeoutMs);
  try {
    const exit = await done;
    if (timedOut) return failure("timeout");
    if (out.overflow()) return { ...failure("no_verdict"), bodyTruncated: true };
    return verdict(out.text(), err.text(), exit);
  } catch (error) { return failure(error.code === "ENOENT" ? "no_binary" : "no_verdict"); }
  finally { clearTimeout(timer); }
}

const porcelain = cwd => gitOk(["status", "--porcelain=v2", "-z", "--untracked-files=all"], { cwd });
async function auditCopy({ root, tree, env, plan, auditor, bin, briefPath, timeoutMs }) {
  const before = await porcelain(root);
  const temp = mkdtempSync(join(env.TMPDIR || tmpdir(), "hstack-audit-"));
  try {
    const copy = join(temp, "tree"), archive = join(temp, "tree.tar");
    mkdirSync(copy);
    await gitOk(["archive", "--format=tar", `--output=${archive}`, tree], { cwd: root });
    execFileSync("tar", ["-xf", archive], { cwd: copy, env, shell: false, timeout: 120_000, stdio: "ignore" });
    const brief = makeBrief(briefPath, plan, tree);
    let argv;
    if (auditor === "claude") {
      argv = ["-p", "--agent", `hstack:${AUDITOR_AGENT_NAME}`, "--allowedTools", "Read", "Glob", "Grep", "--output-format", "json",
        "--no-session-persistence", "--max-budget-usd", "1.00"];
    } else {
      // A random exclusive file inside the copy is readable in plan/sandbox mode and cannot follow a tracked symlink.
      const briefCopy = join(copy, `.hstack-brief-${randomUUID()}.md`);
      writeFileSync(briefCopy, brief, { flag: "wx", mode: 0o600 });
      argv = ["-p", briefCopy, "--agent", AUDITOR_AGENT_NAME, "--mode", "plan", "--sandbox", "--print-timeout", "180s", "--output-format", "json"];
    }
    const result = await invoke(bin, argv, copy, env, auditor === "claude" ? brief : null, timeoutMs);
    try {
      if (treeOid(root, { keepObjects: false }) === tree && (await porcelain(root)).equals(before)) return result;
    } catch { /* Loss of the original repository is also a failed integrity check. */ }
    return { ...failure("mutated"), error: "ERR_AUDIT_MUTATED" };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export async function runCrossAudit(options = {}) {
  const env = options.env ?? process.env;
  if (recursion(env)) return skipped("depth");
  const host = options.host ?? detectHost(env), auditor = auditorFor(options.mode, host);
  if (!auditor) return skipped("off");
  const dataDir = options.dataDir ?? resolveHostPaths(host, env).dataDir;
  const root = realpathSync(options.cwd ?? process.cwd());
  const plan = options.plan === undefined ? currentPlan(dataDir, root) : options.plan;
  if (!plan || !SAFE_ID.test(plan.planId ?? "") || !SAFE_ID.test(safeSegment(plan.conversationKey)) ||
      !Number.isSafeInteger(plan.turnStartStepIndex) || plan.turnStartStepIndex < 0 || plan.root !== root) return skipped("no_plan");
  const resultPath = join(dataDir, "ham", "audits", `${plan.planId}.json`);
  if (attempted(plan) || existsSync(resultPath)) return skipped("already_run");
  if (![1, 2, 3].includes(plan.tier)) return skipped("tier");
  const tree = treeOid(root);
  const current = reserve(dataDir, plan, tree, resultPath);
  if (!current) return skipped("ineligible");
  const now = options.now ?? Date.now, start = new Date(now());
  const ms = options.timeoutMs, timeoutMs = Number.isSafeInteger(ms) && ms > 0 ? Math.min(ms, 600_000) : DEFAULT_TIMEOUT;
  const result = await auditCopy({ root, tree, env: auditEnv(env), plan: current, auditor, bin: options.bins?.[auditor] ?? auditor,
    briefPath: options.briefPath ?? join(dataDir, "ham", "briefs", `${plan.planId}.md`), timeoutMs });
  const end = new Date(now());
  const record = { v: 1, kind: "hstack.cross-audit", planId: plan.planId, auditor, tree, startedAt: start.toISOString(),
    endedAt: end.toISOString(), durationMs: Math.max(0, end - start), ...result };
  writeJson(resultPath, record);
  return record;
}

export async function main(argv = [], options = {}) {
  const env = options.env ?? process.env;
  if (recursion(env)) return 1;
  const stderr = options.stderr ?? process.stderr;
  if (argv.length) { stderr.write("사용법: node scripts/ham/cross-audit.mjs (인자 없음)\n"); return 1; }
  try {
    const host = detectHost(env), dataDir = options.dataDir ?? resolveHostPaths(host, env).dataDir;
    const { resolveCrossAudit } = await import("../governance/config.mjs");
    const { mode, timeoutMs } = resolveCrossAudit(dataDir);
    const result = await runCrossAudit({ env, cwd: options.cwd, dataDir, host, mode, timeoutMs });
    if (result.status === "skipped") stderr.write(`교차 감사 미실행: ${result.reason}\n`);
    else if (result.status === "error") stderr.write(`교차 감사 오류: ${result.error ?? result.code}\n`);
    else (options.stdout ?? process.stdout).write(`${result.body}\n`);
    return result.status === "pass" ? 0 : 1;
  } catch (error) { stderr.write(`교차 감사 실패: ${error.message}\n`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
