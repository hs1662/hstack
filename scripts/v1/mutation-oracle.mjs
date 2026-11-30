// hstack v1.0 DR-04 L2-B Core: Zero-dependency NODE_V8_COVERAGE modified-line intersection
// and sub-second OverlayFS Local Micro-Mutation Oracle.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { probeCowSupport, runInCowOverlay } from "./hlc-ledger.mjs";
import { tokenizeJs } from "./semantic-scope.mjs";

const MAX_LCS_LINES = 2500;
const DEFAULT_MIN_COVERAGE_RATIO = 0.8;
const DEFAULT_MAX_MUTANTS = 3;
const DEFAULT_MUTANT_TIMEOUT_MS = 2000;
const DEFAULT_BASELINE_TIMEOUT_MS = 10_000;

const COMPARISON_MUTATIONS = new Map([
  ["===", "!=="],
  ["!==", "==="],
  ["==", "!="],
  ["!=", "=="],
  [">", "<="],
  ["<", ">="],
  [">=", "<"],
  ["<=", ">"],
]);

const LOGICAL_MUTATIONS = new Map([
  ["&&", "||"],
  ["||", "&&"],
]);

function normalizeRelPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function resolveSafeWorkspaceTarget(workspaceDir, targetRelPath) {
  if (typeof targetRelPath !== "string" || targetRelPath.length === 0 || targetRelPath.includes("\0")) {
    throw new RangeError("targetRelPath must be a non-empty relative path without NUL bytes");
  }
  const normalizedInput = targetRelPath.replace(/\\/g, "/");
  if (isAbsolute(normalizedInput) || /^[A-Za-z]:/.test(normalizedInput)) {
    throw new RangeError(`targetRelPath must be relative to workspaceDir: ${targetRelPath}`);
  }
  const absWorkspace = resolve(workspaceDir);
  const absTarget = resolve(absWorkspace, normalizedInput);
  const rel = relative(absWorkspace, absTarget).replace(/\\/g, "/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new RangeError(`targetRelPath escapes workspaceDir: ${targetRelPath}`);
  }
  return { absWorkspace, absTarget, relPath: rel };
}

function splitLines(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const norm = text.replace(/\r\n/g, "\n");
  const arr = norm.split("\n");
  if (arr.length > 1 && arr[arr.length - 1] === "") arr.pop();
  return arr;
}

// Determine which 1-based line numbers in JS/TS source contain executable tokens
// (excluding blank lines, pure comments, closing-brace-only lines, and pure import/export header lines).
export function getExecutableLineNumbers(source) {
  const tokens = tokenizeJs(String(source ?? ""));
  const byLine = new Map();
  for (const tok of tokens) {
    if (!byLine.has(tok.line)) byLine.set(tok.line, []);
    byLine.get(tok.line).push(tok);
  }
  const executable = new Set();
  for (const [lineNo, lineToks] of byLine.entries()) {
    const first = lineToks[0]?.value;
    if (first === "import") continue;
    // Pure structural punctuation lines like `}`, `});`, `else {`, `try {`, `catch (e) {`
    const hasMeaningful = lineToks.some(
      (t) =>
        t.type === "ident" ||
        t.type === "number" ||
        t.type === "string" ||
        t.type === "regex" ||
        t.value === "return" ||
        t.value === "throw" ||
        t.value === "if" ||
        t.value === "for" ||
        t.value === "while" ||
        t.value === "switch" ||
        t.value === "true" ||
        t.value === "false",
    );
    if (!hasMeaningful) continue;
    // Skip pure `export function foo(...) {` or `function foo(...) {` declaration-only header lines
    const isFnDeclHeaderOnly =
      (first === "function" ||
        (first === "export" && (lineToks[1]?.value === "function" || (lineToks[1]?.value === "async" && lineToks[2]?.value === "function"))) ||
        (first === "async" && lineToks[1]?.value === "function")) &&
      lineToks[lineToks.length - 1]?.value === "{";
    if (isFnDeclHeaderOnly) continue;
    // Skip pure `export { a, b };` re-export lines
    if (first === "export" && lineToks[1]?.value === "{") continue;
    executable.add(lineNo);
  }
  return executable;
}

// Compute 1-based line numbers in `newContent` that were added or modified relative to `oldContent`.
export function computeChangedLineNumbers(oldContent, newContent, { executableOnly = true } = {}) {
  const oldLines = splitLines(String(oldContent ?? ""));
  const newLines = splitLines(String(newContent ?? ""));
  const changed = new Set();

  if (oldLines.length === 0) {
    for (let i = 1; i <= newLines.length; i += 1) changed.add(i);
  } else if (oldLines.length * newLines.length <= MAX_LCS_LINES * 400) {
    // Exact LCS DP with common prefix/suffix trimming for speed.
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
      prefix += 1;
    }
    let oldEnd = oldLines.length - 1;
    let newEnd = newLines.length - 1;
    while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
      oldEnd -= 1;
      newEnd -= 1;
    }
    const a = oldLines.slice(prefix, oldEnd + 1);
    const b = newLines.slice(prefix, newEnd + 1);
    const m = a.length;
    const n = b.length;
    if (m === 0) {
      for (let j = 0; j < n; j += 1) changed.add(prefix + j + 1);
    } else if (n > 0) {
      const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
      for (let i = m - 1; i >= 0; i -= 1) {
        for (let j = n - 1; j >= 0; j -= 1) {
          dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (a[i] === b[j]) {
          i += 1;
          j += 1;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          i += 1;
        } else {
          changed.add(prefix + j + 1);
          j += 1;
        }
      }
      while (j < n) {
        changed.add(prefix + j + 1);
        j += 1;
      }
    }
  } else {
    // Fallback for huge files: multiset frequency difference so newly duplicated lines are still detected.
    const oldCounts = new Map();
    for (const line of oldLines) oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
    for (let j = 0; j < newLines.length; j += 1) {
      if (oldLines[j] === newLines[j]) {
        const rem = oldCounts.get(newLines[j]) ?? 0;
        if (rem > 0) oldCounts.set(newLines[j], rem - 1);
        continue;
      }
      const rem = oldCounts.get(newLines[j]) ?? 0;
      if (rem > 0) {
        oldCounts.set(newLines[j], rem - 1);
      } else {
        changed.add(j + 1);
      }
    }
  }

  if (!executableOnly) return Array.from(changed).sort((a, b) => a - b);
  const execSet = getExecutableLineNumbers(newContent);
  return Array.from(changed)
    .filter((ln) => execSet.has(ln))
    .sort((a, b) => a - b);
}

// Compute 1-based line start/end character offsets and representative non-whitespace token offsets.
function computeLineSpans(source) {
  const lines = source.split("\n");
  const spans = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    const start = offset;
    const end = offset + lineText.length;
    spans.push({ line: i + 1, start, end, text: lineText });
    offset = end + 1;
  }
  return spans;
}

// Match V8 script.url strictly against targetAbsPath or known execution root + targetRelPath
// (prevents unrelated `node_modules/.../index.mjs` files from polluting coverage).
function matchesTargetScriptUrl(scriptUrl, targetAbsPath, targetRelPath, allowedRoots = []) {
  if (typeof scriptUrl !== "string" || !scriptUrl.startsWith("file://")) return false;
  let fsPath;
  try {
    fsPath = fileURLToPath(scriptUrl);
  } catch {
    return false;
  }
  const normFs = fsPath.replace(/\\/g, "/");
  if (targetAbsPath) {
    const normAbs = targetAbsPath.replace(/\\/g, "/");
    if (normFs === normAbs) return true;
    try {
      if (existsSync(fsPath) && existsSync(targetAbsPath) && realpathSync(fsPath) === realpathSync(targetAbsPath)) {
        return true;
      }
    } catch {
      // OverlayFS mount path no longer exists on host after unshare exits; fall through to root-anchored matching.
    }
  }
  const normRel = normalizeRelPath(targetRelPath);
  if (normRel && Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    for (const root of allowedRoots) {
      if (!root) continue;
      const normRoot = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
      if (normFs === `${normRoot}/${normRel}`) return true;
    }
  }
  return false;
}

// Project V8 block-coverage ranges onto 1-based line numbers using innermost-range-wins semantics:
// In V8 coverage, an enclosing function range has count > 0 while an unexecuted inner branch has count === 0.
export function extractExecutedLinesFromV8Coverage(
  coverageDir,
  { targetAbsPath = "", targetRelPath = "", allowedRoots = [], sourceText = "" } = {},
) {
  if (!coverageDir || !existsSync(coverageDir)) {
    return { executedLines: new Set(), matchedScripts: 0 };
  }
  const files = readdirSync(coverageDir).filter((f) => f.endsWith(".json")).sort();
  const spans = computeLineSpans(String(sourceText ?? ""));
  const tokens = tokenizeJs(String(sourceText ?? ""));
  const tokensByLine = new Map();
  for (const tok of tokens) {
    if (!tokensByLine.has(tok.line)) tokensByLine.set(tok.line, []);
    tokensByLine.get(tok.line).push(tok);
  }

  const lineMaxCount = new Map();
  let matchedScripts = 0;

  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(coverageDir, file), "utf8"));
    } catch {
      continue;
    }
    const results = Array.isArray(parsed?.result) ? parsed.result : [];
    for (const script of results) {
      if (!matchesTargetScriptUrl(script.url, targetAbsPath, targetRelPath, allowedRoots)) continue;
      matchedScripts += 1;

      const allRanges = [];
      for (const fn of script.functions || []) {
        for (const range of fn.ranges || []) {
          if (
            Number.isFinite(range.startOffset) &&
            Number.isFinite(range.endOffset) &&
            range.endOffset > range.startOffset &&
            Number.isFinite(range.count)
          ) {
            allRanges.push({
              start: range.startOffset,
              end: range.endOffset,
              len: range.endOffset - range.startOffset,
              count: range.count,
            });
          }
        }
      }
      if (allRanges.length === 0) continue;

      // Sort by ascending span length so the first containing range is guaranteed to be the innermost block.
      allRanges.sort((a, b) => a.len - b.len || a.count - b.count);

      for (const span of spans) {
        const lineToks = tokensByLine.get(span.line);
        if (!lineToks || lineToks.length === 0) continue;
        // Sample representative executable tokens on the line (first non-punctuation + last meaningful token)
        const probeOffsets = new Set();
        for (const tok of lineToks) {
          if (tok.type !== "punct") {
            probeOffsets.add(tok.start);
          }
        }
        if (probeOffsets.size === 0) probeOffsets.add(lineToks[0].start);

        // Every executable token on the line must have innermost count > 0 so single-line
        // branches like `if (cond) return true;` do not count as covered when `return true` never ran.
        let minTokenCount = Infinity;
        let sawMatchedToken = false;
        for (const off of probeOffsets) {
          for (const r of allRanges) {
            if (off >= r.start && off < r.end) {
              sawMatchedToken = true;
              if (r.count < minTokenCount) minTokenCount = r.count;
              break;
            }
          }
        }
        const lineHitCount = sawMatchedToken && minTokenCount < Infinity ? minTokenCount : 0;
        const prev = lineMaxCount.get(span.line) ?? 0;
        if (lineHitCount > prev) lineMaxCount.set(span.line, lineHitCount);
      }
    }
  }

  const executedLines = new Set();
  for (const [ln, cnt] of lineMaxCount.entries()) {
    if (cnt > 0) executedLines.add(ln);
  }
  return { executedLines, matchedScripts };
}

export function computeCoverageIntersection(changedExecutableLines, executedLines, minCoverageRatio = DEFAULT_MIN_COVERAGE_RATIO) {
  const changed = Array.isArray(changedExecutableLines) ? changedExecutableLines : Array.from(changedExecutableLines || []);
  const execSet = executedLines instanceof Set ? executedLines : new Set(executedLines || []);
  if (changed.length === 0) {
    return {
      ratio: 1,
      coveredLines: [],
      uncoveredLines: [],
      passed: true,
      verdict: "COVERED",
    };
  }
  const coveredLines = [];
  const uncoveredLines = [];
  for (const ln of changed) {
    if (execSet.has(ln)) coveredLines.push(ln);
    else uncoveredLines.push(ln);
  }
  const ratio = Number((coveredLines.length / changed.length).toFixed(4));
  const passed = ratio >= minCoverageRatio;
  return {
    ratio,
    coveredLines,
    uncoveredLines,
    passed,
    verdict: passed ? "COVERED" : "UNCOVERED_MODIFICATION",
  };
}

// Generate up to `maxMutants` surgical AST/token-level micro-mutants strictly inside executable code
// (prioritizing modified lines, never touching comments or string literals).
export function generateMicroMutants(source, changedLines = null, maxMutants = DEFAULT_MAX_MUTANTS) {
  const text = String(source ?? "");
  const tokens = tokenizeJs(text);
  const changedSet = changedLines && changedLines.length > 0 ? new Set(changedLines) : null;

  const candidates = [];

  function pushCandidate(priority, kind, tok, replacement, description) {
    candidates.push({
      priority,
      kind,
      line: tok.line,
      start: tok.start,
      end: tok.end,
      original: text.slice(tok.start, tok.end),
      replacement,
      description,
      mutatedSource: text.slice(0, tok.start) + replacement + text.slice(tok.end),
    });
  }

  // Skip loop-header comparison `<` / `<=` inside `for (...; i < n; ...)` to minimize infinite-loop equivalent mutants.
  const forHeaderLines = new Set();
  for (const tok of tokens) {
    if (tok.value === "for") forHeaderLines.add(tok.line);
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (changedSet && !changedSet.has(tok.line)) continue;

    // Priority 1: comparison & equality operators (`===` <-> `!==`, `>` <-> `<=`, etc.)
    if (tok.type === "op" && COMPARISON_MUTATIONS.has(tok.value)) {
      if (forHeaderLines.has(tok.line) && (tok.value === "<" || tok.value === "<=")) continue;
      const rep = COMPARISON_MUTATIONS.get(tok.value);
      pushCandidate(1, "comparison_flip", tok, rep, `Flip '${tok.value}' to '${rep}' at line ${tok.line}`);
      continue;
    }

    // Priority 2: logical operators (`&&` <-> `||`)
    if (tok.type === "op" && LOGICAL_MUTATIONS.has(tok.value)) {
      const rep = LOGICAL_MUTATIONS.get(tok.value);
      pushCandidate(2, "logical_flip", tok, rep, `Flip '${tok.value}' to '${rep}' at line ${tok.line}`);
      continue;
    }

    // Priority 3: boolean return inversion (`return true` <-> `return false`)
    if (tok.value === "return" && (tokens[i + 1]?.value === "true" || tokens[i + 1]?.value === "false")) {
      const nextTok = tokens[i + 1];
      const rep = nextTok.value === "true" ? "false" : "true";
      pushCandidate(3, "boolean_return_flip", nextTok, rep, `Flip 'return ${nextTok.value}' to 'return ${rep}' at line ${nextTok.line}`);
      continue;
    }

    // Priority 4: arithmetic boundary +/-1 (`+ 1` <-> `- 1`)
    if (
      (tok.value === "+" || tok.value === "-") &&
      tokens[i + 1]?.type === "number" &&
      tokens[i + 1].value === "1"
    ) {
      const rep = tok.value === "+" ? "-" : "+";
      pushCandidate(4, "arithmetic_flip", tok, rep, `Flip '${tok.value} 1' to '${rep} 1' at line ${tok.line}`);
      continue;
    }

    // Priority 5: negated `if (cond)` inversion if no operator mutation existed on the line
    if (tok.value === "if" && tokens[i + 1]?.value === "(") {
      let depth = 0;
      let closeIdx = -1;
      for (let k = i + 1; k < tokens.length; k += 1) {
        if (tokens[k].value === "(") depth += 1;
        else if (tokens[k].value === ")") {
          depth -= 1;
          if (depth === 0) {
            closeIdx = k;
            break;
          }
        }
      }
      if (closeIdx > i + 2) {
        const condStart = tokens[i + 2].start;
        const condEnd = tokens[closeIdx - 1].end;
        const condOrig = text.slice(condStart, condEnd);
        candidates.push({
          priority: 5,
          kind: "if_condition_invert",
          line: tok.line,
          start: condStart,
          end: condEnd,
          original: condOrig,
          replacement: `!(${condOrig})`,
          description: `Invert if-condition at line ${tok.line}`,
          mutatedSource: `${text.slice(0, condStart)}!(${condOrig})${text.slice(condEnd)}`,
        });
      }
    }
  }

  candidates.sort((a, b) => a.priority - b.priority || a.line - b.line || a.start - b.start);

  // Deduplicate by line + kind so we probe distinct branches first.
  const selected = [];
  const seenOffsets = new Set();
  for (const c of candidates) {
    if (selected.length >= maxMutants) break;
    const key = `${c.start}:${c.end}`;
    if (seenOffsets.has(key)) continue;
    seenOffsets.add(key);
    selected.push(c);
  }
  return selected;
}

function runCommandInFallbackCopy({ workspaceDir, mutateRelPath = null, mutatedContent = null, argv, env = null, timeoutMs }) {
  const copyDir = mkdtempSync(join(tmpdir(), "hstack-v1-mutcopy-"));
  try {
    cpSync(workspaceDir, copyDir, { recursive: true });
    if (mutateRelPath && typeof mutatedContent === "string") {
      const { absTarget } = resolveSafeWorkspaceTarget(copyDir, mutateRelPath);
      mkdirSync(dirname(absTarget), { recursive: true });
      writeFileSync(absTarget, mutatedContent, "utf8");
    }
    const started = performance.now();
    try {
      const stdout = execFileSync(argv[0], argv.slice(1), {
        cwd: copyDir,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        env: env ? { ...process.env, ...env } : process.env,
      });
      return { exitCode: 0, timedOut: false, stdout, stderr: "", execRoot: copyDir, durationMs: performance.now() - started };
    } catch (error) {
      const timedOut = error?.code === "ETIMEDOUT" || error?.killed === true;
      return {
        exitCode: timedOut ? 124 : Number.isInteger(error?.status) ? error.status : 1,
        timedOut,
        stdout: typeof error?.stdout === "string" ? error.stdout : "",
        stderr: typeof error?.stderr === "string" ? error.stderr : String(error?.message ?? ""),
        execRoot: copyDir,
        durationMs: performance.now() - started,
      };
    }
  } finally {
    rmSync(copyDir, { recursive: true, force: true });
  }
}

function runMutantIsolated({ workspaceDir, mutateRelPath, mutatedContent, argv, timeoutMs, useOverlay }) {
  const { absWorkspace, relPath: safeRelPath } = resolveSafeWorkspaceTarget(workspaceDir, mutateRelPath);
  if (useOverlay) {
    // Write mutant to a host temp file and copy it into the OverlayFS mount before executing the oracle.
    // Lower directory remains 100% untouched by kernel boundary.
    const tmpDir = mkdtempSync(join(tmpdir(), "hstack-v1-mutsrc-"));
    const mutantFile = join(tmpDir, "mutant.src");
    try {
      writeFileSync(mutantFile, mutatedContent, "utf8");
      const started = performance.now();
      const wrapper = 'cp "$1" "./$2" && shift 2 && exec "$@"';
      try {
        const res = runInCowOverlay({
          lowerDir: absWorkspace,
          argv: ["sh", "-c", wrapper, "_", mutantFile, safeRelPath, ...argv],
          timeoutMs,
        });
        return {
          exitCode: res.exitCode,
          timedOut: Boolean(res.timedOut),
          stdout: res.stdout,
          stderr: res.stderr,
          durationMs: performance.now() - started,
        };
      } catch (error) {
        const timedOut = /ETIMEDOUT|timed out/i.test(String(error?.message ?? ""));
        if (timedOut) {
          return { exitCode: 124, timedOut: true, stdout: "", stderr: "timeout", durationMs: performance.now() - started };
        }
        throw error;
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return runCommandInFallbackCopy({ workspaceDir: absWorkspace, mutateRelPath: safeRelPath, mutatedContent, argv, timeoutMs });
}

// End-to-end DR-04 L2-B Proof Oracle:
// 1) Runs baseline oracle under NODE_V8_COVERAGE inside an isolated workspace (OverlayFS or copy).
// 2) Computes modified-executable-line coverage intersection rho_cov -> rejects UNCOVERED_MODIFICATION if < minCoverageRatio.
// 3) Probes up to `maxMutants` (=3) surgical micro-mutants in OverlayFS -> rejects WEAK_ORACLE if killRatio <= minKillRatio.
export function runMutationOracle({
  workspaceDir,
  targetRelPath,
  baselineContent,
  oracleArgv,
  minCoverageRatio = DEFAULT_MIN_COVERAGE_RATIO,
  maxMutants = DEFAULT_MAX_MUTANTS,
  minKillCount = 1,
  stopOnFirstKill = false,
  useOverlay = null,
  baselineTimeoutMs = DEFAULT_BASELINE_TIMEOUT_MS,
  mutantTimeoutMs = DEFAULT_MUTANT_TIMEOUT_MS,
} = {}) {
  const totalStart = performance.now();
  const { absWorkspace, absTarget, relPath } = resolveSafeWorkspaceTarget(workspaceDir, targetRelPath);
  const currentContent = readFileSync(absTarget, "utf8");
  const changedLines = computeChangedLineNumbers(baselineContent ?? "", currentContent, { executableOnly: true });

  const cowSupported = useOverlay !== null ? Boolean(useOverlay) : probeCowSupport().supported;

  // Step 1: Baseline oracle execution with NODE_V8_COVERAGE written to a host tmp dir
  const covDir = mkdtempSync(join(tmpdir(), "hstack-v1-v8cov-"));
  let baselineExit = 0;
  let baselineTimedOut = false;
  let baselineStdout = "";
  let baselineStderr = "";
  let baselineMs = 0;
  let execRoot = absWorkspace;
  let executedLines = new Set();
  let matchedScripts = 0;

  try {
    const baseStart = performance.now();
    if (cowSupported) {
      const res = runInCowOverlay({
        lowerDir: absWorkspace,
        argv: oracleArgv,
        timeoutMs: baselineTimeoutMs,
        env: { NODE_V8_COVERAGE: covDir },
      });
      baselineExit = res.exitCode;
      baselineTimedOut = Boolean(res.timedOut);
      baselineStdout = res.stdout;
      baselineStderr = res.stderr;
      execRoot = res.mountDir || absWorkspace;
    } else {
      const res = runCommandInFallbackCopy({
        workspaceDir: absWorkspace,
        argv: oracleArgv,
        timeoutMs: baselineTimeoutMs,
        env: { NODE_V8_COVERAGE: covDir },
      });
      baselineExit = res.exitCode;
      baselineTimedOut = Boolean(res.timedOut);
      baselineStdout = res.stdout;
      baselineStderr = res.stderr;
      execRoot = res.execRoot || absWorkspace;
    }
    baselineMs = performance.now() - baseStart;

    if (baselineExit !== 0 || baselineTimedOut) {
      return {
        verdict: "BASELINE_FAILED",
        passed: false,
        targetRelPath: relPath,
        usedOverlay: cowSupported,
        baselineExit,
        baselineTimedOut,
        baselineStdout,
        baselineStderr,
        changedLines,
        coverage: null,
        mutation: null,
        timings: {
          baselineMs: Number(baselineMs.toFixed(2)),
          mutationMs: 0,
          overheadMs: Number((performance.now() - totalStart - baselineMs).toFixed(2)),
          totalMs: Number((performance.now() - totalStart).toFixed(2)),
        },
      };
    }

    const covRes = extractExecutedLinesFromV8Coverage(covDir, {
      targetAbsPath: absTarget,
      targetRelPath: relPath,
      allowedRoots: [absWorkspace, execRoot],
      sourceText: currentContent,
    });
    executedLines = covRes.executedLines;
    matchedScripts = covRes.matchedScripts;
  } finally {
    rmSync(covDir, { recursive: true, force: true });
  }

  // Step 2: Coverage intersection check
  const coverage = computeCoverageIntersection(changedLines, executedLines, minCoverageRatio);
  if (!coverage.passed) {
    const totalMs = performance.now() - totalStart;
    return {
      verdict: "UNCOVERED_MODIFICATION",
      passed: false,
      targetRelPath: relPath,
      usedOverlay: cowSupported,
      baselineExit: 0,
      changedLines,
      matchedScripts,
      coverage,
      mutation: { probed: 0, killed: 0, survived: 0, killRatio: 0, details: [] },
      timings: {
        baselineMs: Number(baselineMs.toFixed(2)),
        mutationMs: 0,
        overheadMs: Number(Math.max(0, totalMs - baselineMs).toFixed(2)),
        totalMs: Number(totalMs.toFixed(2)),
      },
    };
  }

  // Step 3: Local Micro-Mutation Probe (<= 3 surgical mutants inside OverlayFS)
  const mutStart = performance.now();
  const mutants = generateMicroMutants(currentContent, changedLines, maxMutants);
  const details = [];
  let killed = 0;

  for (const m of mutants) {
    const res = runMutantIsolated({
      workspaceDir: absWorkspace,
      mutateRelPath: relPath,
      mutatedContent: m.mutatedSource,
      argv: oracleArgv,
      timeoutMs: mutantTimeoutMs,
      useOverlay: cowSupported,
    });
    const isKilled = res.exitCode !== 0 || res.timedOut;
    if (isKilled) killed += 1;
    details.push({
      kind: m.kind,
      line: m.line,
      original: m.original,
      replacement: m.replacement,
      killed: isKilled,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: Number(res.durationMs.toFixed(2)),
    });
    if (stopOnFirstKill && killed >= minKillCount) break;
  }

  const mutationMs = performance.now() - mutStart;
  const probed = details.length;
  const survived = probed - killed;
  const killRatio = probed > 0 ? Number((killed / probed).toFixed(4)) : 1;
  const weakOracle = probed > 0 && killed < minKillCount;
  const totalMs = performance.now() - totalStart;

  return {
    verdict: weakOracle ? "WEAK_ORACLE" : "PASS",
    passed: !weakOracle,
    targetRelPath: relPath,
    usedOverlay: cowSupported,
    baselineExit: 0,
    changedLines,
    matchedScripts,
    coverage,
    mutation: {
      probed,
      killed,
      survived,
      killRatio,
      details,
    },
    timings: {
      baselineMs: Number(baselineMs.toFixed(2)),
      mutationMs: Number(mutationMs.toFixed(2)),
      overheadMs: Number(Math.max(0, totalMs - baselineMs).toFixed(2)),
      totalMs: Number(totalMs.toFixed(2)),
    },
  };
}
