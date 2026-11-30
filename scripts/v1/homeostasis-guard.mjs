// hstack v1.0 DR-05 Core: Single-Source Unicode Script Multilingual Guard,
// Critical Slowing Down (CSD) + Page-Hinkley/CUSUM Homeostasis Controller, and Adaptive Antigen Memory.

const FENCE_LINE_RE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
const INLINE_CODE_RE = /(`+)[^`]*?\1/g;
const URL_RE = /\b(?:https?|ftp|file|conversation):\/\/\S+/gi;
const PATH_RE = /(?:^|[\s([{"'])(?:\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?:\.[A-Za-z0-9]+)?)/g;
const IDENT_RE = /\b(?:[a-z]+_[a-z0-9_]+|[a-z]+-[a-z0-9-]+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|--[A-Za-z0-9-]+)\b/g;
const ALLCAPS_TECH_RE = /\b[A-Z]{2,8}(?:_[A-Z0-9]{1,8})*\b/g;

const SCRIPT_PATTERNS = Object.freeze({
  hangul: /\p{Script=Hangul}/gu,
  latin: /\p{Script=Latin}/gu,
  han: /\p{Script=Han}/gu,
  hiragana: /\p{Script=Hiragana}/gu,
  katakana: /\p{Script=Katakana}/gu,
  cyrillic: /\p{Script=Cyrillic}/gu,
  arabic: /\p{Script=Arabic}/gu,
});

// Common Latin function/clause markers (including accented European prose words) to spot non-technical prose.
const FOREIGN_LATIN_CLAUSE_RE =
  /(?:^|[\s([{"'])(?:the|is|are|was|were|will|would|should|could|have|has|had|this|that|with|from|into|pour|avec|dans|nous|vous|est|sont|une|les|des|und|der|die|das|ist|nicht|mit|für|ein|eine|que|los|las|para|con|una|por|está|son)(?=$|[\s.,!?;:)\]}"'])/giu;

function stripFencedBlocks(text) {
  const out = [];
  let openFence = null;
  for (const line of text.split("\n")) {
    const m = FENCE_LINE_RE.exec(line);
    if (openFence === null) {
      if (m) openFence = m[1];
      else out.push(line);
    } else if (m && m[1][0] === openFence[0] && m[1].length >= openFence.length && m[2].trim() === "") {
      openFence = null;
    }
  }
  return out.join("\n");
}

export function stripStructuredCode(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  const noFence = stripFencedBlocks(text.replace(/\r\n?/g, "\n"));
  return noFence
    .replace(INLINE_CODE_RE, " ")
    .replace(URL_RE, " ")
    .replace(PATH_RE, " ")
    .replace(IDENT_RE, " ")
    .replace(ALLCAPS_TECH_RE, " ");
}

function countMatches(text, regex) {
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}

// Single-source-of-truth multilingual prose guard shared by analyzer and canary.
export function classifyLanguageV1(
  text,
  {
    minNaturalChars = 12,
    minHangulPurity = 0.45,
    minForeignCharsForDrift = 10,
    minNonLatinForeignChars = 4,
  } = {},
) {
  const cleaned = stripStructuredCode(text);
  const counts = {};
  for (const [script, regex] of Object.entries(SCRIPT_PATTERNS)) {
    counts[script] = countMatches(cleaned, regex);
  }

  const nonLatinForeign =
    counts.han + counts.hiragana + counts.katakana + counts.cyrillic + counts.arabic;
  const totalForeign = counts.latin + nonLatinForeign;
  const totalNatural = counts.hangul + totalForeign;

  const nonKoreanScripts = Object.entries(counts)
    .filter(([script, count]) => script !== "hangul" && count > 0)
    .map(([script]) => script);

  if (totalNatural < minNaturalChars && nonLatinForeign < minNonLatinForeignChars) {
    return {
      verdict: "insufficient",
      purity: totalNatural > 0 ? Number((counts.hangul / totalNatural).toFixed(4)) : 1,
      foreignRatio: totalNatural > 0 ? Number((totalForeign / totalNatural).toFixed(4)) : 0,
      nonKoreanScripts,
      counts,
      reason: "insufficient_natural_text",
    };
  }

  const purity = totalNatural > 0 ? counts.hangul / totalNatural : 0;
  const foreignRatio = totalNatural > 0 ? totalForeign / totalNatural : 0;

  // 1. Non-Latin script drift (Japanese/Chinese/Cyrillic/Arabic) is immediately caught even when Latin === 0.
  if (nonLatinForeign >= minNonLatinForeignChars && (counts.hangul === 0 || nonLatinForeign / totalNatural >= 0.25)) {
    return {
      verdict: "drifted",
      purity: Number(purity.toFixed(4)),
      foreignRatio: Number(foreignRatio.toFixed(4)),
      nonKoreanScripts,
      counts,
      reason: "non_latin_script_drift",
    };
  }

  // 2. Latin (including accented European letters via \p{Script=Latin}) prose drift.
  const clauseHits = countMatches(cleaned, FOREIGN_LATIN_CLAUSE_RE);
  if (counts.latin >= minForeignCharsForDrift && purity < minHangulPurity) {
    return {
      verdict: "drifted",
      purity: Number(purity.toFixed(4)),
      foreignRatio: Number(foreignRatio.toFixed(4)),
      nonKoreanScripts,
      counts,
      reason: "low_hangul_purity",
    };
  }

  // 3. Mixed-paragraph embedded foreign clause (e.g., Korean lead + full English/French/German sentence).
  if (counts.latin >= 24 && clauseHits >= 3 && purity < 0.78) {
    return {
      verdict: "drifted",
      purity: Number(purity.toFixed(4)),
      foreignRatio: Number(foreignRatio.toFixed(4)),
      nonKoreanScripts,
      counts,
      reason: "embedded_foreign_clause",
    };
  }

  return {
    verdict: "korean",
    purity: Number(purity.toFixed(4)),
    foreignRatio: Number(foreignRatio.toFixed(4)),
    nonKoreanScripts,
    counts,
    reason: "ok",
  };
}

// --- Critical Slowing Down (CSD) + Page-Hinkley / CUSUM Homeostasis Controller ---

export function createHomeostasisState({
  windowSize = 6,
  targetMean = 0.85,
  cusumDelta = 0.08,
  cusumLambda = 0.45,
  csdAutocorrThreshold = 0.45,
  csdVarianceThreshold = 0.012,
  csdScoreCeiling = 0.78,
} = {}) {
  return {
    config: {
      windowSize,
      targetMean,
      cusumDelta,
      cusumLambda,
      csdAutocorrThreshold,
      csdVarianceThreshold,
      csdScoreCeiling,
    },
    cusum: 0,
    scores: [],
    step: 0,
  };
}

export function compositeHealthScore({
  langPurity = 1,
  errorEntropy = 0,
  editCycleIndex = 0,
  contextPressure = 0,
  verifyProgress = 1,
} = {}) {
  const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  const p = clamp01(langPurity);
  const e = clamp01(errorEntropy);
  const cyc = clamp01(editCycleIndex);
  const ctx = clamp01(contextPressure);
  const prog = clamp01(verifyProgress);
  // Weighted Lyapunov health scalar in [0, 1].
  return Number((0.28 * p + 0.22 * (1 - e) + 0.2 * (1 - cyc) + 0.15 * (1 - ctx) + 0.15 * prog).toFixed(6));
}

export function computeCsdMetrics(values) {
  const n = values.length;
  if (n < 3) return { mean: values.at(-1) ?? 1, variance: 0, lag1Autocorr: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  let varianceSum = 0;
  for (const v of values) varianceSum += (v - mean) ** 2;
  const variance = varianceSum / n;

  let cov = 0;
  let denomLeft = 0;
  let denomRight = 0;
  for (let i = 0; i < n - 1; i += 1) {
    const x = values[i] - mean;
    const y = values[i + 1] - mean;
    cov += x * y;
    denomLeft += x * x;
    denomRight += y * y;
  }
  const denom = Math.sqrt(denomLeft * denomRight);
  const lag1Autocorr = denom > 1e-12 ? cov / denom : 0;

  return {
    mean: Number(mean.toFixed(6)),
    variance: Number(variance.toFixed(6)),
    lag1Autocorr: Number(lag1Autocorr.toFixed(6)),
  };
}

export function stepHomeostasis(state, observation) {
  const cfg = state.config;
  const score = compositeHealthScore(observation);
  const nextScores = [...state.scores, score].slice(-cfg.windowSize);
  const nextCusum = Math.max(0, state.cusum + (cfg.targetMean - score - cfg.cusumDelta));
  const csd = computeCsdMetrics(nextScores);

  let status = "stable";
  if (nextCusum >= cfg.cusumLambda) {
    status = "distill_required";
  } else if (
    nextScores.length >= 4 &&
    csd.mean <= cfg.csdScoreCeiling &&
    csd.lag1Autocorr >= cfg.csdAutocorrThreshold &&
    csd.variance >= cfg.csdVarianceThreshold
  ) {
    status = "early_warning_csd";
  }

  return {
    status,
    score,
    cusum: Number(nextCusum.toFixed(6)),
    csd,
    state: {
      ...state,
      cusum: nextCusum,
      scores: nextScores,
      step: state.step + 1,
    },
  };
}

// --- Adaptive Immune Memory (Antigen Signature Store) ---

export function createAntigenStore() {
  return { entries: new Map() };
}

export function recordAntigen(store, { signature, path = "*", severity = 1, nowMs = Date.now() }) {
  const key = `${path}::${signature}`;
  const prev = store.entries.get(key);
  const count = (prev?.count ?? 0) + 1;
  const weight = Math.min(10, (prev?.weight ?? 0) + Math.max(0.1, severity));
  const record = { key, signature, path, count, weight, lastSeenMs: nowMs };
  store.entries.set(key, record);
  return record;
}

export function queryImmuneBoost(
  store,
  { signature, path = "*", nowMs = Date.now(), halfLifeMs = 7 * 24 * 60 * 60 * 1000 } = {},
) {
  const candidates = [
    store.entries.get(`${path}::${signature}`),
    path !== "*" ? store.entries.get(`*::${signature}`) : null,
  ].filter(Boolean);

  let boost = 0;
  let hits = 0;
  for (const entry of candidates) {
    const elapsed = Math.max(0, nowMs - entry.lastSeenMs);
    const decay = halfLifeMs > 0 ? Math.exp((-Math.LN2 * elapsed) / halfLifeMs) : 1;
    // Secondary immune response scales logarithmically with exposure count.
    boost += entry.weight * (1 + Math.log2(entry.count)) * decay;
    hits += entry.count;
  }

  return {
    boost: Number(boost.toFixed(6)),
    hits,
    escalate: boost >= 1.5,
  };
}
