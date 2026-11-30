// hstack v1.0 DR-04 L4-A Core: Sequential Prover-Verifier Executable Counterexample Game,
// Framing-Bias-Free Audit Packet Builder, and Incentive-Compatible Monotone Escalation State Machine.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { probeCowSupport, runInCowOverlay } from "./hlc-ledger.mjs";
import {
  analyzeDominatorCircuitBreaker,
  buildImportGraph,
  extractSemanticScope,
  verifyReleaseToken,
} from "./semantic-scope.mjs";

const SAFE_WITNESS_FILENAME_RE = /^[A-Za-z0-9._-]{1,80}\.(?:mjs|js|cjs)$/;
const DEFAULT_WITNESS_TIMEOUT_MS = 5000;

// Monotone privilege-reduction ladder: autonomy strictly decreases on repeated rejection.
// There is NO automatic pass / degradation escape hatch at any level.
export const ESCALATION_LEVELS = Object.freeze([
  "direct_edit",
  "isolated_worker_handoff",
  "cross_model_counterexample",
  "human_signed_risk_acceptance",
]);

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function computeSimpleUnifiedDiff(path, baseText, patchedText) {
  const baseLines = String(baseText ?? "").split("\n");
  const patchedLines = String(patchedText ?? "").split("\n");
  const out = [`--- a/${path}`, `+++ b/${path}`];
  const maxLen = Math.max(baseLines.length, patchedLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = baseLines[i];
    const b = patchedLines[i];
    if (a === b) continue;
    if (a !== undefined) out.push(`-${a}`);
    if (b !== undefined) out.push(`+${b}`);
  }
  return out.join("\n");
}

// Build a strictly mechanical, framing-bias-free audit packet.
// Any prover narrative, persuasion note, or self-assessment is intentionally dropped by schema design.
export function buildSanitizedAuditPacket({
  baseFiles = {},
  patchedFiles = {},
  coverageSummary = null,
  mutationSummary = null,
  // Explicitly ignored even if callers pass them:
  proverNarrative: _ignoredNarrative,
  selfAssessment: _ignoredAssessment,
} = {}) {
  const allPaths = Array.from(
    new Set([...Object.keys(baseFiles || {}), ...Object.keys(patchedFiles || {})]),
  ).sort();

  const changedFiles = [];
  const diffs = [];
  const patchedScopes = [];
  const abiChanges = [];
  const dominatorFindings = [];

  for (const relPath of allPaths) {
    const baseText = typeof baseFiles?.[relPath] === "string" ? baseFiles[relPath] : "";
    const patchedText = typeof patchedFiles?.[relPath] === "string" ? patchedFiles[relPath] : "";
    if (patchedText) {
      patchedScopes.push(extractSemanticScope(relPath, patchedText));
    }
    if (baseText === patchedText) continue;

    changedFiles.push(relPath);
    diffs.push(computeSimpleUnifiedDiff(relPath, baseText, patchedText));

    const baseScope = extractSemanticScope(relPath, baseText);
    const nextScope = extractSemanticScope(relPath, patchedText);
    if (baseScope.abiDigest !== nextScope.abiDigest) {
      abiChanges.push({
        path: relPath,
        beforeAbi: baseScope.abiDigest,
        afterAbi: nextScope.abiDigest,
        exportsAfter: nextScope.exports.map((e) => `${e.kind}:${e.name}${e.signature}`),
      });
    }

    const domRes = analyzeDominatorCircuitBreaker({
      targetPath: relPath,
      baselineContent: baseText,
      proposedContent: patchedText,
    });
    if (domRes.violations.length > 0) {
      dominatorFindings.push({
        path: relPath,
        diffDigest: domRes.diffDigest,
        violations: domRes.violations,
      });
    }
  }

  const graph = buildImportGraph(patchedScopes);
  const callGraphEdges = [];
  for (const [from, edges] of graph.forward.entries()) {
    for (const e of edges) {
      callGraphEdges.push({ from, to: e.to, names: e.names, namespace: e.namespace });
    }
  }
  callGraphEdges.sort((a, b) => `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`));

  const body = {
    schema: "hstack.audit-packet.v1",
    changedFiles,
    unifiedDiff: diffs.join("\n"),
    callGraphEdges,
    abiChanges,
    dominatorFindings,
    coverageSummary: coverageSummary
      ? {
          ratio: Number(coverageSummary.ratio ?? 0),
          passed: Boolean(coverageSummary.passed),
          uncoveredLines: Array.isArray(coverageSummary.uncoveredLines) ? [...coverageSummary.uncoveredLines] : [],
        }
      : null,
    mutationSummary: mutationSummary
      ? {
          probed: Number(mutationSummary.probed ?? 0),
          killed: Number(mutationSummary.killed ?? 0),
          killRatio: Number(mutationSummary.killRatio ?? 0),
        }
      : null,
  };

  return {
    ...body,
    packetDigest: sha256(canonicalJson(body)),
  };
}

function runWitnessInDir(workspaceDir, witnessFileName, witnessScript, { timeoutMs, useOverlay }) {
  const safeName = basename(String(witnessFileName || "witness.mjs"));
  if (!SAFE_WITNESS_FILENAME_RE.test(safeName)) {
    throw new RangeError(`Unsafe witnessFileName: ${witnessFileName}`);
  }
  const absDir = resolve(workspaceDir);

  if (useOverlay) {
    const tmpDir = mkdtempSync(join(tmpdir(), "hstack-v1-wit-"));
    const scriptHostPath = join(tmpDir, safeName);
    try {
      writeFileSync(scriptHostPath, String(witnessScript ?? ""), "utf8");
      const started = performance.now();
      // Copy witness into OverlayFS mount root (leaving lowerDir untouched) and execute with Node.
      const wrapper = 'cp "$1" "./$2" && exec "$3" "./$2"';
      try {
        const res = runInCowOverlay({
          lowerDir: absDir,
          argv: ["sh", "-c", wrapper, "_", scriptHostPath, safeName, process.execPath],
          timeoutMs,
        });
        return {
          exitCode: res.exitCode,
          timedOut: Boolean(res.timedOut),
          stdout: res.stdout,
          stderr: res.stderr,
          durationMs: Number((performance.now() - started).toFixed(2)),
        };
      } catch (error) {
        const timedOut = /ETIMEDOUT|timed out/i.test(String(error?.message ?? ""));
        if (timedOut) {
          return { exitCode: 124, timedOut: true, stdout: "", stderr: "timeout", durationMs: Number((performance.now() - started).toFixed(2)) };
        }
        throw error;
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Fallback isolated directory copy
  const copyDir = mkdtempSync(join(tmpdir(), "hstack-v1-witcopy-"));
  try {
    cpSync(absDir, copyDir, { recursive: true });
    const target = join(copyDir, safeName);
    writeFileSync(target, String(witnessScript ?? ""), "utf8");
    const started = performance.now();
    try {
      const stdout = execFileSync(process.execPath, [target], {
        cwd: copyDir,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { exitCode: 0, timedOut: false, stdout, stderr: "", durationMs: Number((performance.now() - started).toFixed(2)) };
    } catch (error) {
      const timedOut = error?.code === "ETIMEDOUT" || error?.killed === true;
      return {
        exitCode: Number.isInteger(error?.status) ? error.status : 1,
        timedOut,
        stdout: typeof error?.stdout === "string" ? error.stdout : "",
        stderr: typeof error?.stderr === "string" ? error.stderr : String(error?.message ?? ""),
        durationMs: Number((performance.now() - started).toFixed(2)),
      };
    }
  } finally {
    rmSync(copyDir, { recursive: true, force: true });
  }
}

// Independently verify a verifier-submitted counterexample witness.
// Hard veto triggers ONLY when the engine reproduces an executable failure or dominator violation.
export function verifyCounterexampleWitness({
  witness,
  baseDir = null,
  patchedDir = null,
  timeoutMs = DEFAULT_WITNESS_TIMEOUT_MS,
  useOverlay = null,
} = {}) {
  if (!witness || typeof witness !== "object") {
    return {
      verdict: "ADVISORY",
      hardVeto: false,
      reason: "missing_witness",
      evidence: null,
    };
  }

  // 1. Style/text-only opinions can NEVER trigger a hard veto.
  if (witness.kind === "opinion") {
    return {
      verdict: "ADVISORY",
      hardVeto: false,
      reason: "non_executable_opinion",
      message: String(witness.message ?? ""),
      evidence: null,
    };
  }

  // 2. Dominator invariant violation trace: engine re-runs analyzer directly (never trusts claims).
  if (witness.kind === "dominator_trace") {
    const res = analyzeDominatorCircuitBreaker({
      targetPath: witness.targetPath ?? "unknown.mjs",
      baselineContent: witness.baselineContent ?? "",
      proposedContent: witness.proposedContent ?? "",
    });
    if (res.blocked) {
      return {
        verdict: "HARD_VETO",
        hardVeto: true,
        reason: "dominator_violation_verified",
        evidence: {
          diffDigest: res.diffDigest,
          violations: res.violations,
        },
      };
    }
    return {
      verdict: "DISMISSED_WITNESS",
      hardVeto: false,
      reason: "dominator_invariant_preserved",
      evidence: { diffDigest: res.diffDigest, violations: [] },
    };
  }

  // 3. Executable failing witness script inside isolated base vs patched sandboxes.
  if (witness.kind === "executable_test") {
    if (!patchedDir) {
      throw new RangeError("patchedDir is required for executable_test witness");
    }
    const mode = witness.mode === "invariant" ? "invariant" : "regression";
    const fileName = witness.witnessFileName || "__hstack_witness__.mjs";
    const cow = useOverlay !== null ? Boolean(useOverlay) : probeCowSupport().supported;

    const after = runWitnessInDir(patchedDir, fileName, witness.witnessScript, { timeoutMs, useOverlay: cow });
    if (after.exitCode === 0 && !after.timedOut) {
      return {
        verdict: "DISMISSED_WITNESS",
        hardVeto: false,
        reason: "witness_passed_on_patched",
        evidence: { before: null, after, usedOverlay: cow },
      };
    }

    if (mode === "invariant") {
      return {
        verdict: "HARD_VETO",
        hardVeto: true,
        reason: after.timedOut ? "invariant_witness_timed_out" : "invariant_witness_verified",
        evidence: { before: null, after, usedOverlay: cow },
      };
    }

    if (!baseDir) {
      return {
        verdict: "DISMISSED_WITNESS",
        hardVeto: false,
        reason: "missing_base_dir_for_regression",
        evidence: { before: null, after, usedOverlay: cow },
      };
    }

    const before = runWitnessInDir(baseDir, fileName, witness.witnessScript, { timeoutMs, useOverlay: cow });
    if (before.exitCode === 0 && !before.timedOut) {
      return {
        verdict: "HARD_VETO",
        hardVeto: true,
        reason: after.timedOut ? "regression_witness_timed_out" : "regression_witness_verified",
        evidence: { before, after, usedOverlay: cow },
      };
    }

    return {
      verdict: "NON_DISCRIMINATING_WITNESS",
      hardVeto: false,
      reason: before.timedOut && after.timedOut ? "witness_timed_out_on_both" : "witness_already_failed_on_base",
      evidence: { before, after, usedOverlay: cow },
    };
  }

  return {
    verdict: "ADVISORY",
    hardVeto: false,
    reason: "unknown_witness_kind",
    evidence: null,
  };
}

// Create initial monotone escalation state.
export function createEscalationState({ level = 0, rejections = 0 } = {}) {
  const clamped = Math.max(0, Math.min(ESCALATION_LEVELS.length - 1, Math.trunc(level)));
  return {
    level: clamped,
    stage: ESCALATION_LEVELS[clamped],
    rejections: Math.max(0, Math.trunc(rejections)),
    status: "IN_PROGRESS",
    autoPass: false,
    history: [],
  };
}

// Advance incentive-compatible monotone escalation state.
// Structural invariant: repeated rejections NEVER relax privileges or trigger auto-pass (E7/E11 removed).
export function advanceEscalationState(state, event = {}) {
  const prev = state ?? createEscalationState();
  const outcome = event.outcome;

  if (outcome === "pass") {
    const proof = event.proof ?? {};
    const proofComplete =
      proof.coveragePassed === true &&
      Number(proof.mutationKilled ?? 0) >= 1 &&
      proof.hardVeto !== true;
    if (proofComplete) {
      return {
        ...prev,
        status: "PASSED",
        autoPass: false,
        history: [...prev.history, { outcome: "pass", level: prev.level, stage: prev.stage, reason: "proof_verified" }],
      };
    }
    // Attempting to pass without complete execution proof counts as a rejection and escalates.
    return advanceEscalationState(prev, { outcome: "reject", reason: "incomplete_execution_proof" });
  }

  if (outcome === "human_sign_off") {
    const check = verifyReleaseToken({
      token: event.releaseToken,
      secret: event.tokenSecret,
      expectedDiffDigest: event.diffDigest,
      expectedTargetPath: event.targetPath,
      usedTokenIds: event.usedTokenIds,
      consume: true,
      nowMs: event.nowMs ?? Date.now(),
    });
    if (check.valid && (check.issuer === "human_sign_off" || check.issuer === "user_vote")) {
      return {
        ...prev,
        status: "PASSED_WITH_HUMAN_SIGN_OFF",
        autoPass: false,
        history: [
          ...prev.history,
          { outcome: "human_sign_off", level: prev.level, stage: prev.stage, tokenId: check.tokenId },
        ],
      };
    }
    const maxLevel = ESCALATION_LEVELS.length - 1;
    return {
      ...prev,
      level: maxLevel,
      stage: ESCALATION_LEVELS[maxLevel],
      rejections: prev.rejections + 1,
      status: "BLOCKED_AWAITING_HUMAN_SIGN_OFF",
      autoPass: false,
      history: [
        ...prev.history,
        { outcome: "human_sign_off_rejected", level: maxLevel, stage: ESCALATION_LEVELS[maxLevel], reason: check.reason },
      ],
    };
  }

  // Default / outcome === "reject": strictly monotone upward escalation, zero auto-pass escape hatch.
  const nextLevel = Math.min(ESCALATION_LEVELS.length - 1, prev.level + 1);
  const nextStage = ESCALATION_LEVELS[nextLevel];
  const nextStatus =
    nextLevel === ESCALATION_LEVELS.length - 1
      ? "BLOCKED_AWAITING_HUMAN_SIGN_OFF"
      : "ESCALATED";

  return {
    ...prev,
    level: nextLevel,
    stage: nextStage,
    rejections: prev.rejections + 1,
    status: nextStatus,
    autoPass: false,
    history: [
      ...prev.history,
      {
        outcome: "reject",
        level: nextLevel,
        stage: nextStage,
        reason: String(event.reason ?? "gate_rejected"),
      },
    ],
  };
}
