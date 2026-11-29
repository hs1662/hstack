// ham_plan I/O: measures the repository, applies the turn budget, and stores one plan per turn.
// The tier decision itself is the pure decideTier in tier.mjs.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { covers } from "../graph/admission.mjs";
import { assertLocalFs } from "../graph/fs-guard.mjs";
import { DEFAULT_SENSITIVE_PATTERNS } from "../governance/constants.mjs";
import { readFactLedger, readGitLedger } from "../governance/fact-ledger.mjs";
import { resolveEffectiveConversationKey } from "../governance/handoff-store.mjs";
import { resolvePluginDataDir } from "../hook-io.mjs";
import { getHostCapabilities } from "../host/host-adapter.mjs";
import { commandLine, decideTier, parseQuark, toGraphSpec } from "./tier.mjs";

export const MAX_PLANS_PER_TURN = 3;
export const MAX_RESPONSE_BYTES = 2048;
const ARG_KEYS = new Set(["action", "quark"]);
const TIER_NEXT = {
  0: "파일을 바꾸지 않는 작업입니다. 평소처럼 답합니다.",
  1: "고친 뒤 위 명령 줄을 그대로 실행하고 verify_completion을 부릅니다.",
  2: "테스트를 먼저 쓰고 위 명령 줄로 실패를 본 뒤 구현합니다.",
  3: "hstack-graph 스킬의 v2 쓰기 절차로 graphSpecPath의 명세를 컴파일합니다.",
};

const bytes = (text) => Buffer.byteLength(text, "utf8");
const safeSegment = (value) => String(value).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "_";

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

export async function runHamPlan({ args, session, dataDir = resolvePluginDataDir(), host }) {
  const unknown = Object.keys(args ?? {}).filter((key) => !ARG_KEYS.has(key));
  if (unknown.length > 0 || args?.action !== "plan") {
    return respond("HAM-PLAN v1 error=ERR_HAM_ARGS", ["- action은 plan이어야 하고 quark 밖의 필드는 받지 않습니다."]);
  }
  const { conversationId = "", transcriptPath = "", cwd = "" } = session ?? {};
  if (!cwd || !transcriptPath) {
    return respond("HAM-PLAN v1 error=ERR_HAM_NO_SESSION", ["- 세션 기록 경로가 없어 계획을 저장할 수 없습니다."]);
  }
  const parsed = parseQuark(args.quark);
  if (parsed.errors.length > 0) {
    return respond("HAM-PLAN v1 error=ERR_HAM_SCHEMA", parsed.errors.map((e) => `- ${e}`));
  }
  const gitLedger = readGitLedger(cwd);
  const root = gitLedger.gitRoot || cwd;
  const ledger = readFactLedger(transcriptPath, cwd, gitLedger.gitRoot || "");
  if (!ledger.transcriptAvailable) {
    return respond("HAM-PLAN v1 error=ERR_HAM_NO_TURN", ["- 세션 기록에서 현재 턴을 찾지 못했습니다."]);
  }
  const conversationKey = resolveEffectiveConversationKey(conversationId, cwd);
  const turn = ledger.turnStartStepIndex;
  const planDir = join(dataDir, "ham", "plans", safeSegment(conversationKey));
  const planPath = join(planDir, `${turn}.json`);
  const planId = `hp_${createHash("sha256").update(`${conversationKey}:${turn}`).digest("hex").slice(0, 16)}`;
  const observed = await observe(parsed.quark, { root, gitLedger, host });

  // No await from here to the plan write: parallel calls in one server cannot read the same attempt count.
  const previous = readJson(planPath);
  const attempts = Number.isSafeInteger(previous?.attempts) ? previous.attempts : 0;
  if (attempts >= MAX_PLANS_PER_TURN) {
    return respond(`HAM-PLAN v1 tier=${previous.tier} plan=${planId} budget=${attempts}/${MAX_PLANS_PER_TURN} error=ERR_HAM_BUDGET`,
      ["- 이 턴의 계획 횟수를 다 썼습니다. 마지막 티어로 진행합니다."]);
  }

  const decision = decideTier(parsed.quark, observed);
  mkdirSync(planDir, { recursive: true });
  let graphSpecPath = null;
  if (decision.tier === 3) {
    graphSpecPath = join(planDir, `${turn}.graph.json`);
    writeJsonAtomic(graphSpecPath, toGraphSpec(parsed.quark));
  }
  const oracles = parsed.quark.units.filter((u) => u.gateArgv)
    .map((u) => ({ unit: u.id, commandLine: commandLine(u.gateArgv), expect: u.expect, oracleScope: u.oracleScope }));
  writeJsonAtomic(planPath, {
    v: 1, planId, conversationKey, turnStartStepIndex: turn, attempts: attempts + 1, tier: decision.tier,
    reasons: decision.reasons, head: gitLedger.gitHead || null, observed, metrics: decision.metrics,
    quark: parsed.quark, oracles, graphSpecPath, plannedAt: new Date().toISOString(),
  });

  return respond(`HAM-PLAN v1 tier=${decision.tier} plan=${planId} budget=${attempts + 1}/${MAX_PLANS_PER_TURN}`, [
    `- 근거: ${decision.reasons.join(", ")}`,
    ...(graphSpecPath ? [`- graphSpecPath: ${graphSpecPath}`] : []),
    `- 다음: ${TIER_NEXT[decision.tier]}`,
    ...oracles.map((o) => `- 오라클 ${o.unit}: ${o.commandLine}`),
  ]);
}
