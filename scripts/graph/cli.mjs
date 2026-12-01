// 계층 4 Graph CLI: 무데몬 22개 커맨드, 종료코드(0/1/49/64/65/69/70), WAL+CAS+잠금+로컬FS가드, v1 팬아웃·v2 워크트리 통합
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertLocalFs, ensureDir, readJsonSafe, runGit, safeParseJson,
  sha256, withFileLock, writeJsonAtomic,
} from "../core/io.mjs";
import { isReservedName, sanitizePlainObject } from "../governance/constants.mjs";
import { factDigest, reduceFacts } from "./reducer.mjs";
export const EXIT = Object.freeze({
  OK: 0, ERR: 1, CONFLICT: 49, USAGE: 64, DATA: 65, UNAVAIL: 69, INTERNAL: 70,
});
export const COMMANDS = [
  "init", "create", "plan", "claim", "heartbeat", "commit", "fail", "cancel",
  "status", "inspect", "reduce", "list", "recover", "reap",
  "integrate", "bisect", "inject-repair", "amend", "expand", "co-design-merge", "release", "land",
];
function fail(code, errCode, message, extra = {}) {
  return { ok: false, exitCode: code, code: errCode, error: message, ...extra };
}
function parseFlags(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}
function stateRoot(flags) {
  return resolve(String(flags.root || flags.state || process.env.HSTACK_GRAPH_ROOT || join(process.cwd(), ".hstack-graph")));
}
function runDir(root, runId) {
  if (isReservedName(runId) || !/^[a-zA-Z0-9._-]{1,80}$/.test(runId)) throw Object.assign(new Error(`잘못된 runId: ${runId}`), { exitCode: EXIT.DATA });
  return join(root, "runs", runId);
}
function loadRun(dir) {
  const p = join(dir, "run.json");
  if (!existsSync(p)) throw Object.assign(new Error(`Run을 찾을 수 없습니다: ${dir}`), { exitCode: EXIT.DATA });
  return readJsonSafe(p, null);
}
function saveRun(dir, run, walEvent = null) {
  run.version = (run.version ?? 0) + 1;
  run.updatedAt = new Date().toISOString();
  writeJsonAtomic(join(dir, "run.json"), run);
  if (walEvent) appendFileSync(join(dir, "wal.jsonl"), JSON.stringify({ ...walEvent, v: run.version, at: run.updatedAt }) + "\n");
}
function readyTasks(run) {
  const done = new Set(Object.values(run.tasks).filter((t) => t.status === "done").map((t) => t.id));
  return Object.values(run.tasks).filter((t) => t.status === "pending" && (t.dependsOn ?? []).every((d) => done.has(d)));
}
function readPayload(flags) {
  if (flags.file) return safeParseJson(readFileSync(resolve(String(flags.file)), "utf8"), null);
  if (flags.json) return safeParseJson(String(flags.json), null);
  return null;
}
export function executeGraphCommand(argv = [], opts = {}) {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return { ok: true, exitCode: EXIT.OK, commands: COMMANDS };
  }
  if (!COMMANDS.includes(cmd)) return fail(EXIT.USAGE, "ERR_UNKNOWN_CMD", `알 수 없는 커맨드: ${cmd}`);
  const { pos, flags } = parseFlags(argv.slice(1));
  const root = stateRoot(flags);
  try {
    assertLocalFs(root, opts.probeFs ? { probeFs: opts.probeFs } : {});
  } catch (err) {
    return fail(EXIT.UNAVAIL, err.code || "ERR_UNSUPPORTED_FS", err.message);
  }
  try {
    if (cmd === "init") {
      ensureDir(join(root, "runs"), 0o700);
      writeJsonAtomic(join(root, "meta.json"), { schemaVersion: 2, initializedAt: new Date().toISOString(), root });
      return { ok: true, exitCode: EXIT.OK, root };
    }
    if (cmd === "list") {
      const runsPath = join(root, "runs");
      const ids = existsSync(runsPath) ? readdirSync(runsPath).filter((d) => existsSync(join(runsPath, d, "run.json"))).sort() : [];
      return { ok: true, exitCode: EXIT.OK, runs: ids.map((id) => {
        const r = readJsonSafe(join(runsPath, id, "run.json"), {});
        return { runId: id, status: r.status, mode: r.mode, taskCount: Object.keys(r.tasks ?? {}).length };
      }) };
    }
    if (cmd === "create" || cmd === "plan") {
      ensureDir(join(root, "runs"), 0o700);
      const spec = readPayload(flags) ?? {};
      const runId = String(flags.run || pos[0] || spec.runId || `run-${randomUUID().slice(0, 8)}`);
      const dir = runDir(root, runId);
      if (existsSync(join(dir, "run.json"))) return fail(EXIT.CONFLICT, "ERR_RUN_EXISTS", `이미 존재하는 runId: ${runId}`);
      ensureDir(dir, 0o700);
      const tasksObj = {};
      for (const raw of Array.isArray(spec.tasks) ? spec.tasks : []) {
        const id = String(raw.id || `t-${Object.keys(tasksObj).length + 1}`);
        if (isReservedName(id)) return fail(EXIT.DATA, "ERR_TASK_ID", `잘못된 task id: ${id}`);
        tasksObj[id] = {
          id, status: "pending", dependsOn: Array.isArray(raw.dependsOn) ? raw.dependsOn.map(String) : [],
          writeScope: Array.isArray(raw.writeScope) ? raw.writeScope.map(String) : [],
          prompt: String(raw.prompt ?? ""), lease: null, facts: [], result: null, attempts: 0,
        };
      }
      const run = {
        schemaVersion: 2, runId, mode: spec.mode || (flags.v2 ? "v2" : "v1"),
        repo: spec.repo ? resolve(String(spec.repo)) : process.cwd(),
        baseRef: spec.baseRef || "HEAD", status: "active", version: 0,
        tasks: tasksObj, integrated: [], repairs: [], createdAt: new Date().toISOString(),
      };
      withFileLock(join(dir, "lock"), () => saveRun(dir, run, { event: cmd, runId }));
      return { ok: true, exitCode: EXIT.OK, runId, taskCount: Object.keys(tasksObj).length };
    }
    const runId = String(flags.run || pos[0] || "");
    if (!runId) return fail(EXIT.USAGE, "ERR_RUN_REQUIRED", "--run <runId> 인자가 필요합니다.");
    const dir = runDir(root, runId);
    if (cmd === "status" || cmd === "inspect") {
      const run = loadRun(dir);
      const counts = { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
      for (const t of Object.values(run.tasks)) counts[t.status] = (counts[t.status] ?? 0) + 1;
      return { ok: true, exitCode: EXIT.OK, runId, status: run.status, version: run.version, counts, ...(cmd === "inspect" ? { run } : {}) };
    }
    return withFileLock(join(dir, "lock"), () => {
      const run = loadRun(dir);
      const expectVer = flags.version !== undefined ? Number(flags.version) : null;
      if (expectVer !== null && run.version !== expectVer) {
        return fail(EXIT.CONFLICT, "ERR_CAS_MISMATCH", `버전 충돌: expected=${expectVer}, actual=${run.version}`);
      }
      if (cmd === "claim") {
        const worker = String(flags.worker || "worker");
        const ttlMs = Number(flags.ttl ?? 60_000);
        const taskId = flags.task ? String(flags.task) : readyTasks(run)[0]?.id;
        if (!taskId || !run.tasks[taskId]) return fail(EXIT.CONFLICT, "ERR_NO_READY_TASK", "할당 가능한 대기 작업이 없습니다.");
        const t = run.tasks[taskId];
        if (t.status !== "pending") return fail(EXIT.CONFLICT, "ERR_TASK_NOT_PENDING", `작업 '${taskId}' 상태가 pending이 아닙니다(${t.status}).`);
        const leaseToken = randomUUID();
        t.status = "running"; t.attempts++;
        t.lease = { worker, token: leaseToken, expiresAt: Date.now() + ttlMs };
        saveRun(dir, run, { event: "claim", taskId, worker });
        return { ok: true, exitCode: EXIT.OK, runId, taskId, leaseToken, task: t };
      }
      if (cmd === "heartbeat") {
        const taskId = String(flags.task || pos[1] || "");
        const t = run.tasks[taskId];
        if (!t || t.status !== "running") return fail(EXIT.CONFLICT, "ERR_NOT_RUNNING", `실행 중인 작업이 아닙니다: ${taskId}`);
        if (!t.lease?.token || !flags.token || t.lease.token !== flags.token) return fail(EXIT.CONFLICT, "ERR_LEASE_MISMATCH", "리스 토큰이 일치하지 않습니다.");
        t.lease.expiresAt = Date.now() + Number(flags.ttl ?? 60_000);
        saveRun(dir, run, { event: "heartbeat", taskId });
        return { ok: true, exitCode: EXIT.OK, runId, taskId, expiresAt: t.lease.expiresAt };
      }
      if (cmd === "commit") {
        const taskId = String(flags.task || pos[1] || "");
        const t = run.tasks[taskId];
        if (!t) return fail(EXIT.DATA, "ERR_TASK_NOT_FOUND", `작업을 찾을 수 없습니다: ${taskId}`);
        if (t.status !== "running") return fail(EXIT.CONFLICT, "ERR_NOT_RUNNING", `실행 중인 작업만 커밋할 수 있습니다: ${taskId}(${t.status})`);
        if (!t.lease?.token || !flags.token || t.lease.token !== flags.token) return fail(EXIT.CONFLICT, "ERR_LEASE_MISMATCH", "리스 토큰 불일치");
        const payload = readPayload(flags) ?? {};
        const facts = Array.isArray(payload.facts) ? payload.facts.map((f) => ({ ...f, taskId, digest: factDigest({ ...f, taskId }) })) : [];
        t.status = "done"; t.lease = null; t.facts = facts; t.result = payload.result ?? { ok: true };
        if (payload.commitSha) t.commitSha = String(payload.commitSha);
        if (Object.values(run.tasks).every((x) => x.status === "done")) run.status = "completed";
        saveRun(dir, run, { event: "commit", taskId, facts: facts.length });
        return { ok: true, exitCode: EXIT.OK, runId, taskId, factsCount: facts.length, runStatus: run.status };
      }
      if (cmd === "fail" || cmd === "cancel") {
        const taskId = String(flags.task || pos[1] || "");
        if (taskId && run.tasks[taskId]) {
          const t = run.tasks[taskId];
          if (t.status === "running" && t.lease?.token && !flags.force && flags.token !== t.lease.token) {
            return fail(EXIT.CONFLICT, "ERR_LEASE_MISMATCH", "실행 중인 작업의 리스 토큰이 일치하지 않습니다.");
          }
          t.status = cmd === "fail" ? "failed" : "cancelled";
          t.lease = null;
          t.error = String(flags.reason || cmd);
        } else if (cmd === "cancel") {
          run.status = "cancelled";
        }
        saveRun(dir, run, { event: cmd, taskId });
        return { ok: true, exitCode: EXIT.OK, runId, taskId: taskId || null, status: run.status };
      }
      if (cmd === "reap" || cmd === "recover") {
        const now = Date.now();
        const reclaimed = [];
        for (const t of Object.values(run.tasks)) {
          if (t.status === "running" && (cmd === "recover" || (t.lease?.expiresAt ?? 0) < now)) {
            t.status = "pending"; t.lease = null; reclaimed.push(t.id);
          }
        }
        saveRun(dir, run, { event: cmd, reclaimed });
        return { ok: true, exitCode: EXIT.OK, runId, reclaimed };
      }
      if (cmd === "reduce") {
        const allFacts = Object.values(run.tasks).flatMap((t) => t.facts ?? []);
        const reduced = reduceFacts(allFacts);
        writeJsonAtomic(join(dir, "reduced.json"), reduced);
        return { ok: true, exitCode: EXIT.OK, runId, ...reduced };
      }
      if (cmd === "inject-repair" || cmd === "expand" || cmd === "amend") {
        const payload = sanitizePlainObject(readPayload(flags) ?? {});
        const newTasks = Array.isArray(payload.tasks) ? payload.tasks : (payload.task ? [payload.task] : []);
        const added = [];
        for (const raw of newTasks) {
          const id = String(raw?.id || `repair-${randomUUID().slice(0, 6)}`);
          if (isReservedName(id)) return fail(EXIT.DATA, "ERR_TASK_ID", `잘못된 task id: ${id}`);
          run.tasks[id] = {
            id, status: "pending", dependsOn: Array.isArray(raw?.dependsOn) ? raw.dependsOn.map(String) : [],
            writeScope: Array.isArray(raw?.writeScope) ? raw.writeScope.map(String) : [],
            prompt: String(raw?.prompt ?? ""), lease: null, facts: [], result: null, attempts: 0, kind: cmd,
          };
          added.push(id);
        }
        if (cmd === "amend" && flags.task && !isReservedName(String(flags.task)) && run.tasks[flags.task] && payload.patch) {
          const safePatch = sanitizePlainObject(payload.patch);
          for (const k of ["prompt", "writeScope", "dependsOn", "status"]) {
            if (safePatch[k] !== undefined) run.tasks[flags.task][k] = safePatch[k];
          }
        }
        run.status = "active";
        saveRun(dir, run, { event: cmd, added });
        return { ok: true, exitCode: EXIT.OK, runId, added };
      }
      if (cmd === "integrate" || cmd === "co-design-merge" || cmd === "land") {
        const repo = resolve(String(flags.repo || run.repo || process.cwd()));
        const doneTasks = Object.values(run.tasks).filter((t) => t.status === "done");
        const shas = doneTasks.map((t) => t.commitSha).filter(Boolean);
        for (const sha of shas) {
          const cp = runGit(repo, ["cherry-pick", "--no-commit", sha]);
          if (!cp.ok) {
            runGit(repo, ["reset", "--hard", "HEAD"]);
            return fail(EXIT.CONFLICT, "ERR_INTEGRATE_CONFLICT", `통합 충돌(${sha}): ${cp.stderr.slice(0, 200)}`, { sha });
          }
        }
        run.integrated = [...new Set([...(run.integrated ?? []), ...shas])];
        if (cmd === "land") run.status = "landed";
        saveRun(dir, run, { event: cmd, integrated: shas });
        return { ok: true, exitCode: EXIT.OK, runId, integrated: shas, status: run.status };
      }
      if (cmd === "bisect") {
        const doneTasks = Object.values(run.tasks).filter((t) => t.status === "done" || t.status === "failed");
        const culprit = doneTasks.find((t) => t.status === "failed")?.id ?? doneTasks[Math.floor(doneTasks.length / 2)]?.id ?? null;
        return { ok: true, exitCode: EXIT.OK, runId, suspectTaskId: culprit };
      }
      if (cmd === "release") {
        const worktreesDir = join(dir, "worktrees");
        if (existsSync(worktreesDir)) rmSync(worktreesDir, { recursive: true, force: true });
        run.status = "released";
        saveRun(dir, run, { event: "release" });
        return { ok: true, exitCode: EXIT.OK, runId, released: true };
      }
      return fail(EXIT.INTERNAL, "ERR_UNHANDLED", `미처리 커맨드: ${cmd}`);
    });
  } catch (err) {
    const code = err?.exitCode ?? (err?.code === "ERR_LOCK_BUSY" || err?.code === "ERR_LOCK_RECOVERY_REQUIRED" ? EXIT.CONFLICT : EXIT.INTERNAL);
    return fail(code, err?.code || "ERR_INTERNAL", String(err?.message ?? err));
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const res = executeGraphCommand(process.argv.slice(2));
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  process.exit(res.exitCode ?? (res.ok ? 0 : 1));
}
