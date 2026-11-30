// Pure quark validation and tier decision. Callers measure the repository and pass it in as `observed`.
import { createHash } from "node:crypto";
import { compileGraph, covers, pathSet } from "../graph/admission.mjs";
import { clampTierCalibration } from "../v1/contextual-bandit.mjs";

export const MAX_QUARK_BYTES = 16_384;
export const MAX_UNITS = 16;
const UNIT_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_ARG_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const QUARK_KEYS = new Set(["goal", "constraints", "assumptions", "units", "signals"]);
const UNIT_KEYS = new Set(["id", "writeScope", "readScope", "dependsOn", "gateArgv", "oracleScope", "expect",
  "timeoutMs", "estimatedMinutes", "prompt"]);
const SIGNAL_KEYS = new Set(["publicApi", "stateMachine", "schema"]);
// Engine admission defaults (scripts/graph/admission.mjs), plus the two-unit floor from the RFC.
const GRAPH_MIN = { units: 2, width: 2, f: 0.65, maxD: 1.2, minutes: 15 };

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const overlaps = (a, b) => a.some((x) => b.some((y) => covers(x, y) || covers(y, x)));

// An oracle is what it runs and what it reads, not what the unit is called.
export function oracleKey(unit) {
  return createHash("sha256").update(JSON.stringify([unit.gateArgv, [...unit.oracleScope].sort()])).digest("hex").slice(0, 32);
}

export function commandLine(argv) {
  return argv.map((arg) => (SAFE_ARG_RE.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(" ");
}

function paths(value, label, errors, { required = false } = {}) {
  if (value === undefined) {
    if (required) errors.push(`${label}이 필요합니다.`);
    return [];
  }
  try {
    const set = pathSet(value, label);
    if (required && set.length === 0) errors.push(`${label}이 비어 있습니다.`);
    return set;
  } catch {
    errors.push(`${label}은 저장소 상대 경로 배열이어야 합니다.`);
    return [];
  }
}

function parseUnit(raw, index, errors) {
  const label = `units[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${label}은 객체여야 합니다.`);
    return null;
  }
  for (const key of Object.keys(raw)) if (!UNIT_KEYS.has(key)) errors.push(`${label}에 허용되지 않은 필드가 있습니다: ${key}`);
  if (typeof raw.id !== "string" || !UNIT_ID_RE.test(raw.id)) errors.push(`${label}.id 형식이 올바르지 않습니다.`);
  const unit = {
    id: raw.id,
    writeScope: paths(raw.writeScope, `${label}.writeScope`, errors, { required: true }),
    readScope: paths(raw.readScope, `${label}.readScope`, errors),
    dependsOn: Array.isArray(raw.dependsOn) && raw.dependsOn.every((d) => typeof d === "string") ? [...raw.dependsOn] : [],
    expect: raw.expect ?? "red",
    estimatedMinutes: raw.estimatedMinutes ?? 1,
    prompt: raw.prompt ?? "",
  };
  if (raw.dependsOn !== undefined && unit.dependsOn.length !== raw.dependsOn.length) errors.push(`${label}.dependsOn은 문자열 배열이어야 합니다.`);
  if (raw.gateArgv !== undefined) {
    if (!Array.isArray(raw.gateArgv) || raw.gateArgv.length === 0 || !raw.gateArgv.every((a) => typeof a === "string" && !a.includes("\0")) || !raw.gateArgv[0]) {
      errors.push(`${label}.gateArgv는 비어 있지 않은 문자열 배열이어야 합니다.`);
    } else {
      unit.gateArgv = [...raw.gateArgv];
    }
    // An oracle without a scope would pin the whole tree.
    unit.oracleScope = paths(raw.oracleScope, `${label}.oracleScope`, errors, { required: true });
  } else if (raw.oracleScope !== undefined) {
    errors.push(`${label}.oracleScope는 gateArgv와 함께만 씁니다.`);
  }
  if (!["red", "green"].includes(unit.expect)) errors.push(`${label}.expect는 red 또는 green이어야 합니다.`);
  if (raw.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < 1000 || raw.timeoutMs > 600_000) errors.push(`${label}.timeoutMs는 1000에서 600000 사이 정수여야 합니다.`);
    else unit.timeoutMs = raw.timeoutMs;
  }
  if (!Number.isSafeInteger(unit.estimatedMinutes) || unit.estimatedMinutes < 1) errors.push(`${label}.estimatedMinutes는 1 이상 정수여야 합니다.`);
  if (typeof unit.prompt !== "string" || unit.prompt.length > 1200) errors.push(`${label}.prompt는 1200자 이하 문자열이어야 합니다.`);
  return unit;
}

// Returns the normalized quark and every schema error found, in Korean, for the model to fix in one round.
export function parseQuark(raw) {
  const errors = [];
  if (!isRecord(raw)) return { quark: null, errors: ["quark는 객체여야 합니다."] };
  let bytes = Infinity;
  try {
    bytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
  } catch {}
  if (bytes > MAX_QUARK_BYTES) errors.push(`quark는 ${MAX_QUARK_BYTES}바이트 이하여야 합니다.`);
  for (const key of Object.keys(raw)) if (!QUARK_KEYS.has(key)) errors.push(`quark에 허용되지 않은 필드가 있습니다: ${key}`);
  if (!isText(raw.goal, 240)) errors.push("goal은 240자 이하의 비어 있지 않은 문자열이어야 합니다.");
  const constraints = raw.constraints ?? [];
  if (!Array.isArray(constraints) || constraints.length > 8 || !constraints.every((c) => isText(c, 160))) {
    errors.push("constraints는 160자 이하 문자열 8개까지입니다.");
  }
  const assumptions = raw.assumptions ?? [];
  if (!Array.isArray(assumptions) || assumptions.length > 5 ||
      !assumptions.every((a) => isRecord(a) && Object.keys(a).every((k) => k === "claim" || k === "falsifier") &&
        isText(a.claim, 160) && isText(a.falsifier, 160))) {
    errors.push("assumptions는 claim과 falsifier를 가진 객체 5개까지입니다.");
  }
  const signals = raw.signals ?? {};
  if (!isRecord(signals) || !Object.entries(signals).every(([k, v]) => SIGNAL_KEYS.has(k) && typeof v === "boolean")) {
    errors.push("signals는 publicApi, stateMachine, schema 불리언만 받습니다.");
  }
  if (!Array.isArray(raw.units) || raw.units.length > MAX_UNITS) {
    errors.push(`units는 ${MAX_UNITS}개 이하의 배열이어야 합니다.`);
    return { quark: null, errors };
  }
  const units = raw.units.map((u, i) => parseUnit(u, i, errors)).filter(Boolean);
  const ids = new Set(units.map((u) => u.id));
  if (ids.size !== units.length) errors.push("units의 id가 겹칩니다.");
  for (const u of units) {
    for (const dep of u.dependsOn) if (!ids.has(dep) || dep === u.id) errors.push(`${u.id}의 dependsOn이 없는 단위를 가리킵니다: ${dep}`);
    if (u.oracleScope && units.some((w) => overlaps(u.oracleScope, w.writeScope))) {
      errors.push(`${u.id}의 oracleScope가 쓰기 범위와 겹칩니다.`);
    }
  }
  // Overlapping oracle scopes make one unit's test write mutate another unit's pin. Two units may share an oracle only whole.
  const gated = units.filter((u) => u.oracleScope && u.gateArgv);
  for (let i = 0; i < gated.length; i++) {
    for (let j = i + 1; j < gated.length; j++) {
      const [a, b] = [gated[i], gated[j]];
      if (overlaps(a.oracleScope, b.oracleScope) && (oracleKey(a) !== oracleKey(b) || a.expect !== b.expect)) {
        errors.push(`${a.id}와 ${b.id}의 oracleScope가 겹칩니다. 겹치려면 gateArgv, oracleScope, expect가 모두 같아야 합니다.`);
      }
    }
  }
  const quark = { goal: raw.goal, constraints, assumptions, units, signals };
  return errors.length > 0 ? { quark: null, errors } : { quark, errors };
}

function defaultPrompt(goal, unit) {
  const lines = [`목표: ${goal}`, `단위 ${unit.id}가 바꿀 경로: ${unit.writeScope.join(", ")}`];
  if (unit.gateArgv) lines.push(`완료 기준 명령: ${commandLine(unit.gateArgv)}`);
  return lines.join("\n");
}

export function toGraphSpec(quark) {
  return {
    schemaVersion: 2,
    nodes: quark.units.map((u) => ({
      id: u.id, kind: "write", writeScope: u.writeScope, readScope: u.readScope, dependsOn: u.dependsOn,
      estimatedMinutes: u.estimatedMinutes, prompt: u.prompt.trim() ? u.prompt : defaultPrompt(quark.goal, u),
      ...(u.gateArgv ? { gateArgv: u.gateArgv } : {}), ...(u.timeoutMs ? { timeoutMs: u.timeoutMs } : {}),
    })),
    limits: { maxAttempts: quark.units.length * 4 },
  };
}

// observed: { scopeIsFile, sensitive, dirtyOverlap, spawn, localFs, gitRepo }, measured by the caller.
// options.calibration (optional): bounded soft-threshold calibration from DR-05 contextual bandit.
export function decideTier(quark, observed, options = {}) {
  const { units } = quark;
  const calibration = options?.calibration ? clampTierCalibration(options.calibration) : null;
  const effectiveMin = calibration
    ? {
        units: GRAPH_MIN.units,
        width: GRAPH_MIN.width,
        f: calibration.minParallelFraction,
        maxD: calibration.maxEdgeDensity,
        minutes: calibration.minEstimatedMinutes,
      }
    : GRAPH_MIN;
  if (units.length === 0) {
    return {
      tier: 0,
      reasons: ["noUnits"],
      metrics: null,
      missingGate: [],
      writeOverlap: [],
      ...(calibration ? { calibration } : {}),
    };
  }
  const missingGate = units.filter((u) => !u.gateArgv).map((u) => u.id);
  const writeOverlap = [];
  for (let i = 0; i < units.length; i++) {
    for (let j = i + 1; j < units.length; j++) {
      if (overlaps(units[i].writeScope, units[j].writeScope)) writeOverlap.push([units[i].id, units[j].id]);
    }
  }
  let metrics = null;
  let compileError = null;
  if (units.length >= effectiveMin.units) {
    try {
      metrics = compileGraph(toGraphSpec(quark)).metrics;
    } catch (error) {
      compileError = error.code ?? "ERR_GRAPH";
    }
  }
  // Hard invariants (units, width, missingGate, writeOverlap, dirtyOverlap, spawn, localFs, gitRepo) are never relaxed.
  const graphChecks = {
    units: units.length >= GRAPH_MIN.units,
    width: (metrics?.width ?? 0) >= GRAPH_MIN.width,
    f: (metrics?.f ?? 0) >= effectiveMin.f,
    d: metrics !== null && metrics.d < effectiveMin.maxD,
    estimatedMinutes: (metrics?.estimatedMinutes ?? 0) >= effectiveMin.minutes,
    missingGate: missingGate.length === 0,
    writeOverlap: writeOverlap.length === 0,
    dirtyOverlap: observed.dirtyOverlap.length === 0,
    spawn: observed.spawn === true,
    localFs: observed.localFs === true,
    gitRepo: observed.gitRepo === true,
  };
  const failed = Object.keys(graphChecks).filter((key) => !graphChecks[key]);
  const base = {
    metrics,
    missingGate,
    writeOverlap,
    ...(compileError ? { compileError } : {}),
    ...(calibration ? { calibration } : {}),
  };
  if (failed.length === 0) return { tier: 3, reasons: ["graph"], ...base };
  const scopes = units.flatMap((u) => u.writeScope);
  const deep = [
    units.length >= 2 && "multipleUnits",
    scopes.length >= 2 && "multiplePaths",
    scopes.some((p) => observed.scopeIsFile[p] === false) && "directoryScope",
    Object.values(quark.signals).some(Boolean) && "signals",
    observed.sensitive && "sensitive",
  ].filter(Boolean);
  if (deep.length > 0) return { tier: 2, reasons: [...deep, ...(units.length >= 2 ? failed : [])], ...base };
  return { tier: 1, reasons: ["single"], ...base };
}
