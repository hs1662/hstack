// ham_plan I/O: measures the repository, applies the turn budget, and stores one plan per turn.
// The tier decision itself is the pure decideTier in tier.mjs.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { covers } from "../graph/admission.mjs";
import { assertLocalFs } from "../graph/fs-guard.mjs";
import { DEFAULT_SENSITIVE_PATTERNS } from "../governance/constants.mjs";
import { readFactLedger, readGitLedger } from "../governance/fact-ledger.mjs";
import { mergeShellWrittenFiles, resolveEffectiveConversationKey } from "../governance/handoff-store.mjs";
import { resolvePluginDataDir } from "../hook-io.mjs";
import { getHostCapabilities } from "../host/host-adapter.mjs";
import { oracleDigest, treeOid } from "./receipt.mjs";
import { appendRun, planDir, readPlan, readRuns } from "./runs.mjs";
import { commandLine, decideTier, oracleKey, parseQuark, toGraphSpec } from "./tier.mjs";

export const MAX_PLANS_PER_TURN = 3;
export const MAX_RESPONSE_BYTES = 2048;
const ARG_KEYS = new Set(["action", "quark", "unit"]);
export const MAX_PINS_PER_UNIT = 2;
const TIER_NEXT = {
  0: "파일을 바꾸지 않는 작업입니다. 평소처럼 답합니다.",
  1: "고친 뒤 위 명령 줄을 그대로 실행하고 verify_completion을 부릅니다.",
  2: "테스트를 먼저 쓰고 위 명령 줄로 실패를 본 뒤 구현합니다.",
  3: "hstack-graph 스킬의 v2 쓰기 절차로 graphSpecPath의 명세를 컴파일합니다.",
};

const bytes = (text) => Buffer.byteLength(text, "utf8");

// The first line is a fixed grammar; detail lines are dropped from the end to fit the byte limit.
function respond(head, lines) {
  const kept = [head];
  for (const line of lines) {
    if (bytes([...kept, line].join("\n")) > MAX_RESPONSE_BYTES - 64) {
      kept.push(`- 나머지 ${lines.length - kept.length + 1}줄은 길이 제한으로 생략했습니다.`);
      break;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

function writeJsonAtomic(path, data) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

async function observe(quark, { root, gitLedger, host }) {
  const writes = quark.units.flatMap((u) => u.writeScope);
  const touched = quark.units.flatMap((u) => [...u.writeScope, ...u.readScope]);
  const scopeIsFile = {};
  for (const path of writes) {
    try {
      scopeIsFile[path] = !statSync(join(root, path)).isDirectory();
    } catch {
      scopeIsFile[path] = true;
    }
  }
  const dirty = gitLedger.dirtyFilesAvailable === false ? null : [...(gitLedger.gitDirtyFiles ?? [])];
  return {
    scopeIsFile,
    sensitive: writes.some((path) => DEFAULT_SENSITIVE_PATTERNS.some((re) => re.test(path))),
    // An unreadable status counts as dirty, so the graph never starts on unknown local changes.
    dirtyOverlap: dirty === null ? ["<git status unavailable>"] : dirty.filter((d) => touched.some((t) => covers(t, d))),
    spawn: getHostCapabilities(host).spawn === true,
    localFs: Boolean(gitLedger.gitRoot) && (await assertLocalFs(root).then(() => true, () => false)),
    gitRepo: Boolean(gitLedger.gitRoot),
  };
}

function sessionTurn(session, dataDir) {
  const { conversationId = "", transcriptPath = "", cwd = "" } = session ?? {};
  if (!cwd || !transcriptPath) return { error: respond("HAM-PLAN v1 error=ERR_HAM_NO_SESSION", ["- 세션 기록 경로가 없어 계획을 저장할 수 없습니다."]) };
  const gitLedger = readGitLedger(cwd);
  const ledger = readFactLedger(transcriptPath, cwd, gitLedger.gitRoot || "");
  if (!ledger.transcriptAvailable) return { error: respond("HAM-PLAN v1 error=ERR_HAM_NO_TURN", ["- 세션 기록에서 현재 턴을 찾지 못했습니다."]) };
  const root = gitLedger.gitRoot ? realpathSync(gitLedger.gitRoot) : cwd;
  const conversationKey = resolveEffectiveConversationKey(conversationId, cwd);
  // The same shell merge verify_completion runs, so a plan and its receipt see the same writes.
  const undiffable = mergeShellWrittenFiles(ledger, { conversationKey, cwd, dirtyFiles: gitLedger.gitDirtyFiles,
    dirtyFilesAvailable: gitLedger.dirtyFilesAvailable, diffNumstat: gitLedger.diffNumstat, dataDir });
  const repoWrites = [...(ledger.turnWrittenFiles ?? [])].filter((p) => !isAbsolute(p) && p !== ".." && !p.startsWith("../"));
  return { gitLedger, root, conversationKey, turn: ledger.turnStartStepIndex, wroteBeforePlan: Boolean(undiffable) || repoWrites.length > 0 };
}

function pinUnit(dataDir, plan, unit) {
  const tree = treeOid(plan.root);
  appendRun(dataDir, plan.conversationKey, { kind: "pin", planId: plan.planId, unit: unit.id, oracleKey: oracleKey(unit), tree,
    oracleDigest: oracleDigest(plan.root, tree, unit.gateArgv, unit.oracleScope) });
}

async function plan(args, ctx, { dataDir, host }) {
  const parsed = parseQuark(args.quark);
  if (parsed.errors.length > 0) return respond("HAM-PLAN v1 error=ERR_HAM_SCHEMA", parsed.errors.map((e) => `- ${e}`));
  const { gitLedger, root, conversationKey, turn } = ctx;
  const dir = planDir(dataDir, conversationKey);
  const planPath = join(dir, `${turn}.json`);
  const observed = await observe(parsed.quark, { root, gitLedger, host });

  // No await from here to the plan write: parallel calls in one server cannot read the same attempt count.
  const previous = readJson(planPath);
  // A receipt cannot vouch for what the turn changed before its base tree, so such a turn keeps the transcript checks.
  if (!previous && ctx.wroteBeforePlan) {
    return respond("HAM-PLAN v1 error=ERR_HAM_WRITES_BEFORE_PLAN", ["- 이 턴은 계획 전에 저장소 파일을 이미 바꿨습니다. 계획 없이 진행하고 기존 완료 검증을 받습니다."]);
  }
  const attempts = Number.isSafeInteger(previous?.attempts) ? previous.attempts : 0;
  if (attempts >= MAX_PLANS_PER_TURN) {
    return respond(`HAM-PLAN v1 tier=${previous.tier} plan=${previous.planId} budget=${attempts}/${MAX_PLANS_PER_TURN} error=ERR_HAM_BUDGET`,
      ["- 이 턴의 계획 횟수를 다 썼습니다. 마지막 티어로 진행합니다."]);
  }
  // A replan inherits the turn's first plan: its id keeps the run lines, its base tree keeps every change in view,
  // and a turn that was ever under a receipt stays under one.
  const planId = previous?.planId ?? `hp_${createHash("sha256").update(`${conversationKey}:${turn}`).digest("hex").slice(0, 16)}`;
  const decided = decideTier(parsed.quark, observed);
  const receiptLocked = Boolean(previous?.receiptLocked) || decided.tier === 1 || decided.tier === 2;
  const decision = receiptLocked && decided.tier === 3 ? { ...decided, tier: 2, reasons: ["receiptLocked", ...decided.reasons] } : decided;
  mkdirSync(dir, { recursive: true });
  let graphSpecPath = null;
  if (decision.tier === 3) {
    graphSpecPath = join(dir, `${turn}.graph.json`);
    writeJsonAtomic(graphSpecPath, toGraphSpec(parsed.quark));
  }
  const gated = parsed.quark.units.filter((u) => u.gateArgv);
  const oracles = gated.map((u) => ({ unit: u.id, key: oracleKey(u), commandLine: commandLine(u.gateArgv), expect: u.expect, oracleScope: u.oracleScope }));
  const record = {
    v: 1, planId, conversationKey, turnStartStepIndex: turn, attempts: attempts + 1, tier: decision.tier,
    reasons: decision.reasons, receiptLocked, root: previous?.root ?? root, head: previous ? previous.head : gitLedger.gitHead || null,
    baseTree: previous ? previous.baseTree : gitLedger.gitRoot ? treeOid(root) : null,
    observed, metrics: decision.metrics, quark: parsed.quark, oracles, graphSpecPath, plannedAt: new Date().toISOString(),
  };
  writeJsonAtomic(planPath, record);
  // Tier 1 has no failing-first step, so its oracles are pinned with the plan. An oracle pinned earlier in the turn keeps
  // that pin under any unit name, and an oracle first seen after a write is left unpinned: nothing proves it was not weakened.
  if (decision.tier === 1 && record.baseTree) {
    const runs = readRuns(dataDir, conversationKey).filter((r) => r.planId === planId);
    const pinned = new Set(runs.filter((r) => r.kind === "pin").map((r) => r.oracleKey));
    const written = runs.some((r) => r.kind === "write");
    for (const unit of gated) if (!pinned.has(oracleKey(unit)) && !written) pinUnit(dataDir, record, unit);
  }

  return respond(`HAM-PLAN v1 tier=${decision.tier} plan=${planId} budget=${attempts + 1}/${MAX_PLANS_PER_TURN}`, [
    `- 근거: ${decision.reasons.join(", ")}`,
    ...(graphSpecPath ? [`- graphSpecPath: ${graphSpecPath}`] : []),
    `- 다음: ${TIER_NEXT[decision.tier]}`,
    ...oracles.map((o) => `- 오라클 ${o.unit}: ${o.commandLine}`),
  ]);
}

function pin(args, ctx, { dataDir }) {
  const record = readPlan(dataDir, ctx.conversationKey, ctx.turn);
  const head = (code) => `HAM-PLAN v1 ${record ? `tier=${record.tier} plan=${record.planId} ` : ""}error=${code}`;
  if (!record) return respond(head("ERR_HAM_NO_PLAN"), ["- 이 턴의 계획이 없습니다. 먼저 plan을 부릅니다."]);
  if (record.tier !== 2 || !record.baseTree) return respond(head("ERR_HAM_PIN_TIER"), ["- pin은 저장소 안의 Tier 2 계획에서만 씁니다."]);
  const gated = record.quark.units.filter((u) => u.gateArgv);
  const targets = args.unit === undefined ? gated : gated.filter((u) => u.id === args.unit);
  if (targets.length === 0) return respond(head("ERR_HAM_UNIT"), ["- 오라클이 있는 단위를 지정합니다."]);
  const runs = readRuns(dataDir, record.conversationKey).filter((r) => r.planId === record.planId);
  for (const unit of targets) {
    const pins = runs.filter((r) => r.kind === "pin" && r.oracleKey === oracleKey(unit));
    if (pins.length >= MAX_PINS_PER_UNIT) return respond(head("ERR_HAM_PIN_BUDGET"), [`- ${unit.id}는 이미 ${MAX_PINS_PER_UNIT}번 고정했습니다.`]);
    // A green baseline taken after an edit would prove nothing about the edit.
    if (pins.length > 0 && unit.expect === "green" && runs.some((r) => r.kind === "write" && r.line > pins[0].line)) {
      return respond(head("ERR_HAM_REPIN_AFTER_WRITE"), [`- ${unit.id}는 green 단위라 쓰기 뒤에 다시 고정할 수 없습니다.`]);
    }
  }
  for (const unit of targets) pinUnit(dataDir, record, unit);
  return respond(`HAM-PLAN v1 tier=${record.tier} plan=${record.planId} pinned=${targets.map((u) => u.id).join(",")}`, [
    "- 고정한 오라클의 테스트 파일이 이후 바뀌면 영수증이 무효가 됩니다.",
    ...targets.map((u) => `- 오라클 ${u.id}: ${commandLine(u.gateArgv)}`),
  ]);
}

export async function runHamPlan({ args, session, dataDir = resolvePluginDataDir(), host }) {
  const unknown = Object.keys(args ?? {}).filter((key) => !ARG_KEYS.has(key));
  const action = args?.action;
  if (unknown.length > 0 || !["plan", "pin"].includes(action) || (action === "pin" && args.quark !== undefined) ||
      (action === "plan" && args.unit !== undefined) || (args.unit !== undefined && typeof args.unit !== "string")) {
    return respond("HAM-PLAN v1 error=ERR_HAM_ARGS", ["- action은 plan(quark) 또는 pin(unit 선택)이어야 합니다."]);
  }
  const ctx = sessionTurn(session, dataDir);
  if (ctx.error) return ctx.error;
  return action === "plan" ? plan(args, ctx, { dataDir, host }) : pin(args, ctx, { dataDir });
}
