// hstack v1.0 DR-05 Core: Single-Source Unicode Script Multilingual Guard,
// Critical Slowing Down (CSD) + Page-Hinkley/CUSUM Homeostasis Controller, and Adaptive Antigen Memory.

const FENCE_LINE_RE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
const URL_RE = /\b(?:https?|ftp|file|conversation):\/\/\S+/gi;
const PATH_RE = /(?:^|[\s([{"'])(?:\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?:\.[A-Za-z0-9]+)?)/g;
const IDENT_RE = /\b(?:[a-z]+_[a-z0-9_]+|[a-z]+-[a-z0-9-]+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|--[A-Za-z0-9-]+)\b/g;
const ALLCAPS_TECH_RE = /\b[A-Z]{2,8}(?:_[A-Z0-9]{1,8})*\b/g;

export const SCRIPT_PATTERNS = Object.freeze({
  hangul: /\p{Script=Hangul}/gu,
  latin: /\p{Script=Latin}/gu,
  han: /\p{Script=Han}/gu,
  hiragana: /\p{Script=Hiragana}/gu,
  katakana: /\p{Script=Katakana}/gu,
  cyrillic: /\p{Script=Cyrillic}/gu,
  arabic: /\p{Script=Arabic}/gu,
});

export const HAS_HANGUL_SCRIPT_RE = /\p{Script=Hangul}/u;
export const HAS_LATIN_SCRIPT_RE = /\p{Script=Latin}/u;
export const LATIN_WORD_UNICODE_RE = /\p{Script=Latin}+(?:['’-]\p{Script=Latin}+)*/gu;

// Common Latin function/clause markers (including accented European prose words) to spot non-technical prose.
export const FOREIGN_LATIN_CLAUSE_RE =
  /(?:^|[\s([{"'])(?:the|is|are|was|were|will|would|should|could|have|has|had|this|that|with|from|into|pour|avec|dans|nous|vous|est|sont|une|les|des|cette|pour|mais|très|und|der|die|das|ist|nicht|mit|für|ein|eine|diese|sind|werden|que|los|las|para|con|una|por|está|son|esta|este|como)(?=$|[\s.,!?;:)\]}"'])/giu;

const NON_ENGLISH_EUROPEAN_CLAUSE_RE =
  /(?:^|[\s([{"'])(?:pour|avec|dans|nous|vous|est|sont|une|les|des|cette|mais|très|und|der|die|das|ist|nicht|mit|für|ein|eine|diese|sind|werden|que|los|las|para|con|una|por|está|son|esta|este|como)(?=$|[\s.,!?;:)\]}"'])/giu;

function stripFencedBlocksLinear(text) {
  const lines = text.split("\n");
  const maxFenceLen = 16;
  const nextCloser = new Array(lines.length).fill(-1);
  const pending = { "`": new Array(maxFenceLen + 1).fill(-1), "~": new Array(maxFenceLen + 1).fill(-1) };
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = FENCE_LINE_RE.exec(lines[i]);
    if (!m) continue;
    const marker = m[1];
    nextCloser[i] = pending[marker[0]][Math.min(marker.length, maxFenceLen)];
    if (m[2].trim() === "") {
      const slots = pending[marker[0]];
      for (let len = 3; len <= Math.min(marker.length, maxFenceLen); len += 1) slots[len] = i;
    }
  }
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!FENCE_LINE_RE.test(lines[i])) out.push(lines[i]);
    else if (nextCloser[i] !== -1) i = nextCloser[i];
  }
  return out.join("\n");
}

// True O(N) backtick-run scanner using pre-indexed length buckets (prevents O(N^2) on unclosed runs).
function stripInlineCodeLinear(text) {
  if (!text.includes("`")) return text;
  const runs = [];
  for (let i = 0; i < text.length; ) {
    if (text[i] !== "`") {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < text.length && text[j] === "`") j += 1;
    runs.push({ start: i, end: j, len: j - i });
    i = j;
  }
  const indicesByLen = new Map();
  for (let idx = 0; idx < runs.length; idx += 1) {
    const len = runs[idx].len;
    let bucket = indicesByLen.get(len);
    if (!bucket) {
      bucket = [];
      indicesByLen.set(len, bucket);
    }
    bucket.push(idx);
  }
  const cursorByLen = new Map();
  let out = "";
  let pos = 0;
  for (let idx = 0; idx < runs.length; idx += 1) {
    const run = runs[idx];
    if (run.start < pos) continue;
    const list = indicesByLen.get(run.len);
    let cur = cursorByLen.get(run.len) ?? 0;
    while (cur < list.length && list[cur] <= idx) cur += 1;
    cursorByLen.set(run.len, cur);
    if (cur < list.length) {
      const closeRun = runs[list[cur]];
      out += `${text.slice(pos, run.start)} `;
      pos = closeRun.end;
      cursorByLen.set(run.len, cur + 1);
    }
  }
  return pos === 0 ? text : out + text.slice(pos);
}

export function stripStructuredCode(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  const noFence = stripFencedBlocksLinear(text.replace(/\r\n?/g, "\n"));
  return stripInlineCodeLinear(noFence)
    .replace(URL_RE, " ")
    .replace(PATH_RE, " ")
    .replace(IDENT_RE, " ")
    .replace(ALLCAPS_TECH_RE, " ");
}

function countMatches(text, regex) {
  if (typeof text !== "string" || text.length === 0) return 0;
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}

export function measureUnicodeScripts(text) {
  const input = typeof text === "string" ? text : "";
  const counts = {};
  for (const [script, regex] of Object.entries(SCRIPT_PATTERNS)) {
    counts[script] = countMatches(input, regex);
  }
  const hangulCount = counts.hangul;
  const latinCount = counts.latin;
  const nonLatinForeignCount =
    counts.han + counts.hiragana + counts.katakana + counts.cyrillic + counts.arabic;
  const foreignCount = latinCount + nonLatinForeignCount;
  const naturalCharCount = hangulCount + foreignCount;
  const hangulRatio = naturalCharCount > 0 ? hangulCount / naturalCharCount : 0;
  const nonKoreanScripts = Object.entries(counts)
    .filter(([script, count]) => script !== "hangul" && count > 0)
    .map(([script]) => script);

  return {
    hangulCount,
    latinCount,
    nonLatinForeignCount,
    foreignCount,
    naturalCharCount,
    hangulRatio,
    nonKoreanScripts,
    counts,
  };
}

export function detectNonLatinScriptDrift(
  metrics,
  { minNonLatinForeignChars = 4, minNonLatinShare = 0.25 } = {},
) {
  if (!metrics || typeof metrics !== "object") return false;
  const nonLatin = Number.isFinite(metrics.nonLatinForeignCount) ? metrics.nonLatinForeignCount : 0;
  const hangul = Number.isFinite(metrics.hangulCount) ? metrics.hangulCount : 0;
  const natural = Number.isFinite(metrics.naturalCharCount) ? metrics.naturalCharCount : hangul + nonLatin;
  return nonLatin >= minNonLatinForeignChars && (hangul === 0 || nonLatin / Math.max(1, natural) >= minNonLatinShare);
}

export function countForeignLatinClauseHits(text, { europeanOnly = false } = {}) {
  return countMatches(text, europeanOnly ? NON_ENGLISH_EUROPEAN_CLAUSE_RE : FOREIGN_LATIN_CLAUSE_RE);
}

export function isForeignLatinProseToken(token) {
  if (typeof token !== "string" || token.length === 0) return false;
  return !HAS_HANGUL_SCRIPT_RE.test(token) && HAS_LATIN_SCRIPT_RE.test(token);
}

// Single-source-of-truth multilingual prose guard shared by analyzer and canary.
export function classifyLanguageV1(
  text,
  {
    minNaturalChars = 12,
    minHangulPurity = 0.45,
    minForeignCharsForDrift = 10,
    minNonLatinForeignChars = 4,
    extractor = stripStructuredCode,
  } = {},
) {
  const cleaned = typeof extractor === "function" ? extractor(text) : stripStructuredCode(text);
  const metrics = measureUnicodeScripts(cleaned);
  const { hangulCount, latinCount, nonLatinForeignCount, foreignCount, naturalCharCount, nonKoreanScripts, counts } =
    metrics;

  if (naturalCharCount < minNaturalChars && nonLatinForeignCount < minNonLatinForeignChars) {
    return {
      verdict: "insufficient",
      purity: naturalCharCount > 0 ? Number((hangulCount / naturalCharCount).toFixed(4)) : 1,
      foreignRatio: naturalCharCount > 0 ? Number((foreignCount / naturalCharCount).toFixed(4)) : 0,
      nonKoreanScripts,
      counts,
      reason: "insufficient_natural_text",
    };
  }

  const purity = naturalCharCount > 0 ? hangulCount / naturalCharCount : 0;
  const foreignRatio = naturalCharCount > 0 ? foreignCount / naturalCharCount : 0;

  // 1. Non-Latin script drift (Japanese/Chinese/Cyrillic/Arabic) is immediately caught even when Latin === 0.
  if (detectNonLatinScriptDrift(metrics, { minNonLatinForeignChars })) {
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
  const clauseHits = countForeignLatinClauseHits(cleaned);
  if (latinCount >= minForeignCharsForDrift && purity < minHangulPurity) {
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
  if (latinCount >= 24 && clauseHits >= 3 && purity < 0.78) {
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
  requireConsecutiveDecline = false,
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
      requireConsecutiveDecline,
    },
    cusum: 0,
    scores: [],
    step: 0,
  };
}

export function extractHomeostasisObservation({
  langPurity = null,
  turnExecutions = [],
  turnVerifyFailures = 0,
  turnConsecutiveVerifyFailures = 0,
  failedExecutionsInTurn = 0,
  maxSingleFileEdits = 0,
  inputTokens = null,
  cacheCreationTokens = null,
  cacheReadTokens = null,
  baselineContextTokens = null,
  hasCodeWrite = false,
  thresholds = {},
} = {}) {
  const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  const tokenLimit =
    Number.isFinite(thresholds?.inputTokensWarning) && thresholds.inputTokensWarning > 0
      ? thresholds.inputTokensWarning
      : 120_000;
  const dynamicLimit =
    Number.isFinite(thresholds?.dynamicTokensWarning) && thresholds.dynamicTokensWarning > 0
      ? thresholds.dynamicTokensWarning
      : 80_000;
  const hardLimit =
    Number.isFinite(thresholds?.hardContextTokensWarning) && thresholds.hardContextTokensWarning > 0
      ? thresholds.hardContextTokensWarning
      : 200_000;
  const churnLimit =
    Number.isFinite(thresholds?.repeatedFileEditChurn) && thresholds.repeatedFileEditChurn > 0
      ? thresholds.repeatedFileEditChurn
      : 5;

  const purity = typeof langPurity === "number" && Number.isFinite(langPurity) ? clamp01(langPurity) : 1;

  const execs = Array.isArray(turnExecutions) ? turnExecutions : [];
  const totalExecs = execs.length;
  const failedFromList = execs.filter((e) => e && (e.failed === true || (Number.isInteger(e.exitCode) && e.exitCode !== 0))).length;
  const failedCount = Math.max(failedFromList, Number.isFinite(failedExecutionsInTurn) ? failedExecutionsInTurn : 0);
  const denomExecs = Math.max(totalExecs, failedCount);
  const failRatio = denomExecs > 0 ? clamp01(failedCount / denomExecs) : 0;
  const consecFail = Number.isFinite(turnConsecutiveVerifyFailures) ? Math.max(0, turnConsecutiveVerifyFailures) : 0;
  const errorEntropy = denomExecs > 0 || consecFail > 0 ? clamp01(failRatio * 0.6 + clamp01(consecFail / 3) * 0.4) : 0;

  const edits = Number.isFinite(maxSingleFileEdits) ? Math.max(0, maxSingleFileEdits) : 0;
  const editCycleIndex = clamp01(edits / churnLimit);

  const totalTokens =
    (typeof inputTokens === "number" && Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0) +
    (typeof cacheCreationTokens === "number" && Number.isFinite(cacheCreationTokens) ? Math.max(0, cacheCreationTokens) : 0) +
    (typeof cacheReadTokens === "number" && Number.isFinite(cacheReadTokens) ? Math.max(0, cacheReadTokens) : 0);
  const hasBaseline = typeof baselineContextTokens === "number" && Number.isFinite(baselineContextTokens) && baselineContextTokens >= 0;
  const contextPressure = hasBaseline
    ? (totalTokens >= hardLimit
        ? 1
        : clamp01(Math.max(0, totalTokens - baselineContextTokens) / dynamicLimit))
    : clamp01(totalTokens / tokenLimit);

  let verifyProgress = 1;
  if (hasCodeWrite) {
    const verifyExecs = execs.filter((e) => e && e.kind === "verification");
    const passedVerify = verifyExecs.filter((e) => e.failed !== true && (!Number.isInteger(e.exitCode) || e.exitCode === 0)).length;
    const totalVerify = Math.max(verifyExecs.length, passedVerify + (Number.isFinite(turnVerifyFailures) ? Math.max(0, turnVerifyFailures) : 0));
    if (totalVerify === 0) {
      verifyProgress = 0.5;
    } else {
      verifyProgress = clamp01(passedVerify / totalVerify - clamp01(consecFail / 6) * 0.25);
    }
  }

  return {
    langPurity: Number(purity.toFixed(6)),
    errorEntropy: Number(errorEntropy.toFixed(6)),
    editCycleIndex: Number(editCycleIndex.toFixed(6)),
    contextPressure: Number(contextPressure.toFixed(6)),
    verifyProgress: Number(verifyProgress.toFixed(6)),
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

  const hasConsecutiveDecline =
    nextScores.length >= 3 &&
    nextScores[nextScores.length - 1] < nextScores[nextScores.length - 2] &&
    nextScores[nextScores.length - 2] < nextScores[nextScores.length - 3];

  let status = "stable";
  if (nextCusum >= cfg.cusumLambda) {
    status = "distill_required";
  } else if (
    nextScores.length >= 4 &&
    csd.mean <= cfg.csdScoreCeiling &&
    csd.lag1Autocorr >= cfg.csdAutocorrThreshold &&
    csd.variance >= cfg.csdVarianceThreshold &&
    (!cfg.requireConsecutiveDecline || hasConsecutiveDecline)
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
