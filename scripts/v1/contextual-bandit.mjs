// hstack v1.0 DR-05 Contextual Bandit (LinUCB & Seeded Thompson Sampling) for HAM Tier Calibration.
// Pure zero-dependency linear algebra (6x6 Gauss-Jordan inverse + Cholesky sampling) with cold-start safety guard.
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const BANDIT_CONTEXT_DIM = 6;
export const DEFAULT_BANDIT_MIN_SAMPLES = 20;
export const MAX_AUDIT_TAIL_BYTES = 4 * 1024 * 1024;

export const TIER_POLICY_ARMS = Object.freeze({
  strict: Object.freeze({
    arm: "strict",
    minParallelFraction: 0.75,
    minEstimatedMinutes: 20,
    maxEdgeDensity: 1.0,
    maxBatchSize: 3,
  }),
  default: Object.freeze({
    arm: "default",
    minParallelFraction: 0.65,
    minEstimatedMinutes: 15,
    maxEdgeDensity: 1.2,
    maxBatchSize: 4,
  }),
  balanced: Object.freeze({
    arm: "balanced",
    minParallelFraction: 0.55,
    minEstimatedMinutes: 12,
    maxEdgeDensity: 1.4,
    maxBatchSize: 6,
  }),
  aggressive: Object.freeze({
    arm: "aggressive",
    minParallelFraction: 0.45,
    minEstimatedMinutes: 8,
    maxEdgeDensity: 1.6,
    maxBatchSize: 8,
  }),
});

export const TIER_CALIBRATION_BOUNDS = Object.freeze({
  minParallelFraction: Object.freeze([0.45, 0.8]),
  minEstimatedMinutes: Object.freeze([8, 25]),
  maxEdgeDensity: Object.freeze([0.8, 1.8]),
  maxBatchSize: Object.freeze([2, 8]),
});

const ARM_NAMES = Object.freeze(Object.keys(TIER_POLICY_ARMS));

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function clamp01(v) {
  return clamp(v, 0, 1);
}

export function clampTierCalibration(raw = {}) {
  const def = TIER_POLICY_ARMS.default;
  const f = clamp(
    Number.isFinite(raw.minParallelFraction) ? raw.minParallelFraction : def.minParallelFraction,
    TIER_CALIBRATION_BOUNDS.minParallelFraction[0],
    TIER_CALIBRATION_BOUNDS.minParallelFraction[1],
  );
  const mins = Math.round(
    clamp(
      Number.isFinite(raw.minEstimatedMinutes) ? raw.minEstimatedMinutes : def.minEstimatedMinutes,
      TIER_CALIBRATION_BOUNDS.minEstimatedMinutes[0],
      TIER_CALIBRATION_BOUNDS.minEstimatedMinutes[1],
    ),
  );
  const maxD = clamp(
    Number.isFinite(raw.maxEdgeDensity) ? raw.maxEdgeDensity : def.maxEdgeDensity,
    TIER_CALIBRATION_BOUNDS.maxEdgeDensity[0],
    TIER_CALIBRATION_BOUNDS.maxEdgeDensity[1],
  );
  const maxBatchSize = Math.round(
    clamp(
      Number.isFinite(raw.maxBatchSize) ? raw.maxBatchSize : def.maxBatchSize,
      TIER_CALIBRATION_BOUNDS.maxBatchSize[0],
      TIER_CALIBRATION_BOUNDS.maxBatchSize[1],
    ),
  );
  return {
    arm: typeof raw.arm === "string" && Object.hasOwn(TIER_POLICY_ARMS, raw.arm) ? raw.arm : "default",
    minParallelFraction: Number(f.toFixed(4)),
    minEstimatedMinutes: mins,
    maxEdgeDensity: Number(maxD.toFixed(4)),
    maxBatchSize,
    coldStart: Boolean(raw.coldStart),
    ...(Number.isInteger(raw.sampleCount) ? { sampleCount: raw.sampleCount } : {}),
    ...(typeof raw.algorithm === "string" ? { algorithm: raw.algorithm } : {}),
  };
}

export function extractTierContext(quark = {}, observed = {}, metrics = null) {
  const units = Array.isArray(quark?.units) ? quark.units : [];
  const unitCount = units.length;
  const width = Number.isFinite(metrics?.width) ? metrics.width : Math.min(unitCount, 1);
  const f = Number.isFinite(metrics?.f) ? metrics.f : 0;
  const d = Number.isFinite(metrics?.d) ? metrics.d : 0;
  const estMins = Number.isFinite(metrics?.estimatedMinutes)
    ? metrics.estimatedMinutes
    : units.reduce((acc, u) => acc + (Number.isFinite(u?.estimatedMinutes) ? u.estimatedMinutes : 1), 0);
  const antigenBoost = Number.isFinite(observed?.antigenBoost) ? observed.antigenBoost : 0;

  return [
    1,
    Number(clamp01(unitCount / 8).toFixed(6)),
    Number(clamp01(width / 6).toFixed(6)),
    Number(clamp01(f).toFixed(6)),
    Number(clamp01(d / 2).toFixed(6)),
    Number(clamp01(Math.max(estMins / 45, antigenBoost / 5)).toFixed(6)),
  ];
}

export function normalizeContextVector(vec) {
  const out = new Array(BANDIT_CONTEXT_DIM).fill(0);
  out[0] = 1;
  if (!Array.isArray(vec)) return out;
  for (let i = 0; i < BANDIT_CONTEXT_DIM; i += 1) {
    const v = Number(vec[i]);
    out[i] = Number.isFinite(v) ? clamp(v, -10, 10) : i === 0 ? 1 : 0;
  }
  return out;
}

export function computeOutcomeReward({
  passed = false,
  durationMs = 0,
  totalTokens = 0,
  conflictCount = 0,
  retryCount = 0,
  rejectCount = 0,
} = {}) {
  const base = passed ? 1.0 : 0.12;
  const dur = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const tok = Number.isFinite(totalTokens) && totalTokens > 0 ? totalTokens : 0;
  const conflicts = Number.isFinite(conflictCount) && conflictCount > 0 ? conflictCount : 0;
  const retries = Number.isFinite(retryCount) && retryCount > 0 ? retryCount : 0;
  const rejects = Number.isFinite(rejectCount) && rejectCount > 0 ? rejectCount : 0;

  const timePenalty = clamp(dur / 300_000, 0, 0.25);
  const tokenPenalty = clamp(tok / 400_000, 0, 0.2);
  const conflictPenalty = clamp(conflicts * 0.14, 0, 0.35);
  const retryPenalty = clamp((retries + rejects) * 0.08, 0, 0.25);
  return Number(clamp01(base - timePenalty - tokenPenalty - conflictPenalty - retryPenalty).toFixed(6));
}

function makeIdentity(d, lambda) {
  const M = Array.from({ length: d }, () => new Array(d).fill(0));
  for (let i = 0; i < d; i += 1) M[i][i] = lambda;
  return M;
}

function invertMatrix(matrix) {
  const n = matrix.length;
  const aug = matrix.map((row, i) => [
    ...row,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    let maxVal = Math.abs(aug[col][col]);
    for (let row = col + 1; row < n; row += 1) {
      const val = Math.abs(aug[row][col]);
      if (val > maxVal) {
        maxVal = val;
        pivot = row;
      }
    }
    if (maxVal < 1e-12) {
      return makeIdentity(n, 1);
    }
    if (pivot !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivot];
      aug[pivot] = tmp;
    }
    const diag = aug[col][col];
    for (let j = 0; j < 2 * n; j += 1) aug[col][j] /= diag;
    for (let row = 0; row < n; row += 1) {
      if (row === col) continue;
      const factor = aug[row][col];
      if (factor === 0) continue;
      for (let j = 0; j < 2 * n; j += 1) aug[row][j] -= factor * aug[col][j];
    }
  }
  return aug.map((row) => row.slice(n));
}

function choleskyLower(matrix) {
  const n = matrix.length;
  const L = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let sum = 0;
      for (let k = 0; k < j; k += 1) sum += L[i][k] * L[j][k];
      if (i === j) {
        const val = matrix[i][i] - sum;
        L[i][j] = val > 1e-12 ? Math.sqrt(val) : 1e-6;
      } else {
        L[i][j] = L[j][j] > 1e-12 ? (matrix[i][j] - sum) / L[j][j] : 0;
      }
    }
  }
  return L;
}

function matVec(M, v) {
  return M.map((row) => row.reduce((acc, val, i) => acc + val * v[i], 0));
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

function makeSeededPrng(seed = 20261130) {
  let x = (Number.isInteger(seed) ? seed : 20261130) >>> 0;
  if (x === 0) x = 20261130;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) + 1) / 4294967297;
  };
}

function sampleGaussian(rand) {
  const u1 = Math.max(1e-12, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export function createContextualBandit({
  dim = BANDIT_CONTEXT_DIM,
  lambda = 1.0,
  alpha = 0.35,
  minSamples = DEFAULT_BANDIT_MIN_SAMPLES,
  algorithm = "linucb",
  seed = 20261130,
  arms = ARM_NAMES,
} = {}) {
  const filteredArms = Array.isArray(arms)
    ? [...new Set(arms.filter((a) => typeof a === "string" && Object.hasOwn(TIER_POLICY_ARMS, a)))]
    : [];
  const safeArms = filteredArms.length > 0 ? filteredArms : [...ARM_NAMES];
  const state = Object.create(null);
  for (const arm of safeArms) {
    state[arm] = {
      A: makeIdentity(dim, lambda),
      b: new Array(dim).fill(0),
      count: 0,
      rewardSum: 0,
    };
  }
  return {
    dim,
    lambda,
    alpha,
    minSamples,
    algorithm: algorithm === "thompson" ? "thompson" : "linucb",
    seed,
    totalSamples: 0,
    arms: safeArms,
    state,
  };
}

export function updateBandit(model, { arm, context, reward }) {
  if (!model || !Object.hasOwn(model.state, arm)) return model;
  const x = normalizeContextVector(context);
  const r = clamp01(Number(reward));
  const s = model.state[arm];
  for (let i = 0; i < model.dim; i += 1) {
    s.b[i] += r * x[i];
    for (let j = 0; j < model.dim; j += 1) {
      s.A[i][j] += x[i] * x[j];
    }
  }
  s.count += 1;
  s.rewardSum += r;
  model.totalSamples += 1;
  return model;
}

export function selectBanditArm(model, context, { algorithm, seed, ignoreColdStart = false } = {}) {
  const x = normalizeContextVector(context);
  const algo = algorithm === "thompson" ? "thompson" : algorithm === "linucb" ? "linucb" : model.algorithm;
  if (!ignoreColdStart && model.totalSamples < model.minSamples) {
    return {
      arm: "default",
      coldStart: true,
      algorithm: algo,
      sampleCount: model.totalSamples,
      scores: {},
    };
  }

  const rand = algo === "thompson" ? makeSeededPrng(seed ?? model.seed + model.totalSamples) : null;
  const scores = {};
  let bestArm = model.arms[0] ?? "default";
  let bestScore = -Infinity;

  for (const arm of model.arms) {
    const s = model.state[arm];
    const Ainv = invertMatrix(s.A);
    const theta = matVec(Ainv, s.b);
    let score;
    if (algo === "thompson") {
      const L = choleskyLower(Ainv);
      const z = Array.from({ length: model.dim }, () => sampleGaussian(rand));
      const noise = matVec(L, z);
      const thetaSample = theta.map((t, i) => t + model.alpha * noise[i]);
      score = dot(thetaSample, x);
    } else {
      const mean = dot(theta, x);
      const variance = Math.max(0, dot(x, matVec(Ainv, x)));
      score = mean + model.alpha * Math.sqrt(variance);
    }
    scores[arm] = Number(score.toFixed(6));
    if (score > bestScore) {
      bestScore = score;
      bestArm = arm;
    }
  }

  return {
    arm: bestArm,
    coldStart: false,
    algorithm: algo,
    sampleCount: model.totalSamples,
    scores,
  };
}

export function recommendTierCalibration(model, context, options = {}) {
  const selection = selectBanditArm(model, context, options);
  const preset = TIER_POLICY_ARMS[selection.arm] ?? TIER_POLICY_ARMS.default;
  return clampTierCalibration({
    ...preset,
    arm: selection.arm,
    coldStart: selection.coldStart,
    sampleCount: selection.sampleCount,
    algorithm: selection.algorithm,
  });
}

function readBoundedTailUtf8(filePath, maxBytes = MAX_AUDIT_TAIL_BYTES) {
  let fd = null;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return "";
    const toRead = Math.min(size, maxBytes);
    const startOffset = size - toRead;
    const buf = Buffer.allocUnsafe(toRead);
    let readTotal = 0;
    while (readTotal < toRead) {
      const n = readSync(fd, buf, readTotal, toRead - readTotal, startOffset + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    let text = buf.subarray(0, readTotal).toString("utf8");
    // Drop a potentially split first line when reading a tail slice of a large audit.jsonl.
    if (startOffset > 0) {
      const firstNl = text.indexOf("\n");
      text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
    }
    return text;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}

function readOutcomeRecords(auditSource, maxBytes = MAX_AUDIT_TAIL_BYTES) {
  if (Array.isArray(auditSource)) {
    return auditSource.filter((r) => r && typeof r === "object" && (r.eventType === "ham_outcome" || r.event === "ham_outcome"));
  }
  if (typeof auditSource !== "string" || auditSource.trim().length === 0) return [];
  const filePath = auditSource.endsWith(".jsonl") ? auditSource : join(auditSource, "audit.jsonl");
  if (!existsSync(filePath)) return [];
  try {
    const content = readBoundedTailUtf8(filePath, maxBytes);
    const out = [];
    for (const rawLine of content.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || !trimmed.includes("ham_outcome")) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && (parsed.eventType === "ham_outcome" || parsed.event === "ham_outcome")) {
          out.push(parsed);
        }
      } catch {
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function fitBanditFromAuditLog(auditSource, options = {}) {
  const model = createContextualBandit(options);
  const records = readOutcomeRecords(auditSource);
  for (const rec of records) {
    const arm = typeof rec.arm === "string" && Object.hasOwn(TIER_POLICY_ARMS, rec.arm) ? rec.arm : "default";
    const context = Array.isArray(rec.context) ? rec.context : extractTierContext({}, {}, rec.metrics ?? null);
    const reward = Number.isFinite(rec.reward) ? rec.reward : computeOutcomeReward(rec);
    updateBandit(model, { arm, context, reward });
  }
  return model;
}
