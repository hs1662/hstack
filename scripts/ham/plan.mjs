// 계층 4 HAM: 트리거 감지, Quark 검증, 티어 결정(T1/T2/T3), plan/pin/converge 상태 머신, HSTACK-RECEIPT v1
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import {
  canonicalJson, computeWorkspaceKey, defaultDataDir, ensureDir,
  readJsonSafe, sha256, withFileLock, writeJsonAtomic,
} from "../core/io.mjs";
import { isReservedName } from "../governance/constants.mjs";
const MAX_QUARK_BYTES = 16_384;
const MAX_UNITS = 16;
const MAX_CONVERGE_PER_TURN = 4;
const UNIT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const HAM_TRIGGER_RE = /(?:^|\s)\/(?:hstack:)?ham-mode\b|ham(?:모드|-mode)?\s*(?:으로|로)\s*(?:해|진행|실행)/i;
const err = (code, message) => ({ ok: false, code, error: message });
export function detectHamTrigger(prompt) {
  return typeof prompt === "string" && HAM_TRIGGER_RE.test(prompt);
}
export function parseQuark(quark) {
  if (!quark || typeof quark !== "object" || Array.isArray(quark)) return err("ERR_HAM_SCHEMA", "quark 객체가 필요합니다.");
  if (Buffer.byteLength(JSON.stringify(quark), "utf8") > MAX_QUARK_BYTES) {
    return err("ERR_HAM_QUARK_TOO_LARGE", `quark 크기가 ${MAX_QUARK_BYTES}바이트를 초과했습니다.`);
  }
  const goal = typeof quark.goal === "string" ? quark.goal.trim() : "";
  if (!goal) return err("ERR_HAM_GOAL_EMPTY", "goal 한 문장이 필요합니다.");
  if (!Array.isArray(quark.units) || quark.units.length === 0) return err("ERR_HAM_UNITS_EMPTY", "최소 1개의 쓰기 단위가 필요합니다.");
  if (quark.units.length > MAX_UNITS) return err("ERR_HAM_TOO_MANY_UNITS", `쓰기 단위는 최대 ${MAX_UNITS}개까지 허용됩니다.`);
  const seenIds = new Set();
  const units = [];
  for (const u of quark.units) {
    if (!u || typeof u !== "object") return err("ERR_HAM_UNIT_INVALID", "잘못된 단위 객체입니다.");
    const id = String(u.id ?? "");
    if (!UNIT_ID_RE.test(id) || isReservedName(id)) return err("ERR_HAM_UNIT_ID", `잘못된 단위 ID: ${id}`);
    if (seenIds.has(id)) return err("ERR_HAM_DUPLICATE_UNIT", `중복 단위 ID: ${id}`);
    seenIds.add(id);
    const normScopes = (arr) => (Array.isArray(arr) ? arr.filter((p) => typeof p === "string" && p.trim()).map((p) => {
      const s = p.replace(/\\/g, "/").trim();
      if (s.startsWith("/") || /^[A-Za-z]:/.test(s)) return s;
      const n = posix.normalize(s).replace(/^\.\//, "").replace(/\/+$/, "");
      return n || ".";
    }) : []);
    const hasEscape = (arr) => arr.some((p) => !p || p.startsWith("/") || /^[A-Za-z]:/.test(p) || p === ".." || p.startsWith("../") || p.includes("\0"));
    const writeScope = normScopes(u.writeScope);
    const readScope = normScopes(u.readScope);
    const oracleScope = normScopes(u.oracleScope);
    if (writeScope.length === 0) return err("ERR_HAM_WRITE_SCOPE_EMPTY", `단위 '${id}'에 writeScope가 비어 있습니다.`);
    if (hasEscape(writeScope) || hasEscape(readScope) || hasEscape(oracleScope)) {
      return err("ERR_HAM_PATH_ESCAPE", `단위 '${id}'의 경로가 저장소 바깥을 가리킵니다.`);
    }
    const gateArgv = Array.isArray(u.gateArgv) ? u.gateArgv.map(String).filter(Boolean) : [];
    if (gateArgv.length > 0 && oracleScope.length === 0) {
      return err("ERR_HAM_ORACLE_SCOPE_REQUIRED", `단위 '${id}'에 gateArgv가 있으면 oracleScope가 필수입니다.`);
    }
    units.push({
      id, writeScope, readScope, oracleScope, gateArgv,
      dependsOn: Array.isArray(u.dependsOn) ? u.dependsOn.map(String) : [],
      expect: u.expect === "green" ? "green" : "red",
      estimatedMinutes: Number.isFinite(Number(u.estimatedMinutes)) ? Number(u.estimatedMinutes) : 5,
      prompt: typeof u.prompt === "string" && u.prompt.trim() ? u.prompt.trim() : `${goal} (${writeScope.join(", ")})`,
    });
  }
  // 의존성 존재·순환 검증
  for (const u of units) {
    for (const dep of u.dependsOn) {
      if (!seenIds.has(dep)) return err("ERR_HAM_DEP_MISSING", `단위 '${u.id}'의 의존성 '${dep}'가 없습니다.`);
    }
  }
  const visiting = new Set(), visited = new Set();
  const byId = new Map(units.map((u) => [u.id, u]));
  const hasCycle = (id) => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const d of byId.get(id).dependsOn) if (hasCycle(d)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  for (const u of units) if (hasCycle(u.id)) return err("ERR_HAM_DEP_CYCLE", `의존성 순환 감지: ${u.id}`);
  // 독립(비의존) 단위 간 writeScope 겹침 검증
  const canReach = (a, b, seen = new Set()) => {
    if (a === b) return true;
    if (seen.has(a)) return false;
    seen.add(a);
    return byId.get(a).dependsOn.some((d) => canReach(d, b, seen));
  };
  const scopesOverlap = (a, b) => a === "." || b === "." || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  for (let i = 0; i < units.length; i++) {
    for (let j = i + 1; j < units.length; j++) {
      if (canReach(units[i].id, units[j].id) || canReach(units[j].id, units[i].id)) continue;
      const overlap = units[i].writeScope.filter((p) => units[j].writeScope.some((q) => scopesOverlap(p, q)));
      if (overlap.length > 0) {
        return err("ERR_HAM_SCOPE_OVERLAP", `병렬 단위 '${units[i].id}'·'${units[j].id}'의 writeScope 충돌: ${overlap.join(", ")}`);
      }
    }
  }
  return {
    ok: true,
    quark: {
      goal, units,
      constraints: Array.isArray(quark.constraints) ? quark.constraints.map(String) : [],
      assumptions: Array.isArray(quark.assumptions) ? quark.assumptions : [],
      signals: quark.signals && typeof quark.signals === "object" ? quark.signals : {},
    },
  };
}
export function decideTier(quark) {
  const unitCount = quark.units.length;
  const totalFiles = new Set(quark.units.flatMap((u) => u.writeScope)).size;
  const sig = quark.signals ?? {};
  const highSignal = Boolean(sig.publicApi || sig.schema || sig.stateMachine);
  if (unitCount >= 3 || (unitCount >= 2 && highSignal)) return "T3";
  if (unitCount >= 2 || totalFiles >= 3 || highSignal || quark.units.some((u) => u.gateArgv.length > 0)) return "T2";
  return "T1";
}
function hamStorePaths(cwd, dataDir) {
  const wk = computeWorkspaceKey(cwd || process.cwd());
  const dir = join(resolve(dataDir || defaultDataDir()), "ham", wk);
  ensureDir(dir);
  return { dir, stateFile: join(dir, "state.json"), lock: join(dir, ".ham.lock"), runsLog: join(dir, "runs.jsonl") };
}
export function runHamPlan({ action, quark, unit, runId, cwd = process.cwd(), conversationId = "", dataDir = defaultDataDir() } = {}) {
  const { stateFile, lock, runsLog } = hamStorePaths(cwd, dataDir);
  return withFileLock(lock, () => {
    const state = readJsonSafe(stateFile, { activePlan: null, pinnedUnits: {}, convergeCounts: {} });
    if (action === "plan") {
      const parsed = parseQuark(quark);
      if (!parsed.ok) return parsed;
      const tier = decideTier(parsed.quark);
      const id = `ham-${randomUUID().slice(0, 8)}`;
      const plan = {
        runId: id, tier, quark: parsed.quark, conversationId,
        createdAt: new Date().toISOString(),
        digest: sha256(canonicalJson(parsed.quark)).slice(0, 16),
      };
      state.activePlan = plan;
      state.pinnedUnits = {};
      state.convergeCounts[id] = 0;
      writeJsonAtomic(stateFile, state);
      appendFileSync(runsLog, JSON.stringify({ event: "plan", runId: id, tier, units: parsed.quark.units.length, at: plan.createdAt }) + "\n");
      return { ok: true, action: "plan", runId: id, tier, digest: plan.digest, units: parsed.quark.units.map((u) => u.id) };
    }
    if (action === "pin") {
      if (!state.activePlan) return err("ERR_HAM_NO_PLAN", "고정할 활성 계획이 없습니다. 먼저 action='plan'을 실행하세요.");
      const targets = unit
        ? state.activePlan.quark.units.filter((u) => u.id === unit)
        : state.activePlan.quark.units.filter((u) => u.gateArgv.length > 0);
      if (unit && targets.length === 0) return err("ERR_HAM_UNIT_NOT_FOUND", `단위를 찾을 수 없습니다: ${unit}`);
      const pinned = [];
      for (const u of targets) {
        state.pinnedUnits[u.id] = {
          oracleScope: u.oracleScope, gateArgv: u.gateArgv, expect: u.expect,
          pinnedAt: new Date().toISOString(),
          hash: sha256(canonicalJson({ oracleScope: u.oracleScope, gateArgv: u.gateArgv })).slice(0, 16),
        };
        pinned.push(u.id);
      }
      writeJsonAtomic(stateFile, state);
      return { ok: true, action: "pin", runId: state.activePlan.runId, pinned };
    }
    if (action === "converge") {
      if (!state.activePlan) return err("ERR_HAM_NO_PLAN", "수렴 판정할 활성 계획이 없습니다.");
      const targetRunId = runId || state.activePlan.runId;
      if (targetRunId !== state.activePlan.runId) return err("ERR_HAM_RUN_MISMATCH", `활성 runId(${state.activePlan.runId})와 일치하지 않습니다.`);
      const count = Number(state.convergeCounts[targetRunId] ?? 0) + 1;
      if (count > MAX_CONVERGE_PER_TURN) {
        return err("ERR_HAM_CONVERGE_BUDGET", `수렴 호출 한도(${MAX_CONVERGE_PER_TURN}회)를 초과했습니다.`);
      }
      state.convergeCounts[targetRunId] = count;
      const units = state.activePlan.quark.units;
      const missingPins = units.filter((u) => u.gateArgv.length > 0 && !state.pinnedUnits[u.id]).map((u) => u.id);
      const verdict = missingPins.length > 0 ? "repair" : (count >= MAX_CONVERGE_PER_TURN ? "stop" : "land");
      writeJsonAtomic(stateFile, state);
      appendFileSync(runsLog, JSON.stringify({ event: "converge", runId: targetRunId, verdict, attempt: count, at: new Date().toISOString() }) + "\n");
      return { ok: true, action: "converge", runId: targetRunId, verdict, attempt: count, missingPins };
    }
    return err("ERR_HAM_UNKNOWN_ACTION", `지원하지 않는 action: ${action}`);
  });
}
export function computeTurnReceipt({ ledger = null, cwd = process.cwd(), dataDir = defaultDataDir() } = {}) {
  const { stateFile } = hamStorePaths(cwd, dataDir);
  const state = existsSync(stateFile) ? readJsonSafe(stateFile, null) : null;
  if (!state?.activePlan) return null;
  const verdict = ledger?.lastGatePassed ? "LANDED" : (ledger?.turnToolFailures > 0 ? "REPAIR_NEEDED" : "IN_PROGRESS");
  const line = `[HSTACK-RECEIPT v1] run=${state.activePlan.runId} tier=${state.activePlan.tier} verdict=${verdict} units=${state.activePlan.quark.units.length}`;
  return { version: 1, runId: state.activePlan.runId, tier: state.activePlan.tier, verdict, line };
}
