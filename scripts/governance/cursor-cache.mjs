// L0 Incremental Byte-Cursor + HLC Checkpoint Cache for PostInvocation hooks.
// Stored outside session-state locks so hook reads/writes stay O(delta) and lock-free.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readClaudeTranscript } from "../host/claude-transcript.mjs";
import { pickPreferredTranscriptPath, resolvePluginDataDir, resolveTranscriptCandidates } from "../hook-io.mjs";
import { PRE_TOOL_DENIAL_NEEDLE } from "../transcript.mjs";
import {
  advancePostReplayState,
  createPostReplayState,
  decideFromPostReplayState,
} from "../transcript/decide-post.mjs";
import { recordToStep } from "../transcript/steps.mjs";
import { createHlc, formatHlc, readIncrementalJsonl, tickHlc } from "../v1/hlc-ledger.mjs";

export const CURSOR_SCHEMA_VERSION = 1;
const AGY_RECORD_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "SYSTEM_MESSAGE", "GENERIC", "ERROR_MESSAGE"]);
const MAX_GENERIC_PROBE_BYTES = 1024 * 1024;
const COLD_FULL_SCAN_FALLBACK_BYTES = 8 * 1024 * 1024;

function canonicalFilePath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

export function resolveCursorCachePath(filePath, dataDir = resolvePluginDataDir()) {
  const key = createHash("sha256").update(canonicalFilePath(filePath), "utf8").digest("hex").slice(0, 24);
  return join(dataDir, "cursors", `${key}.json`);
}

function readCheckpoint(cachePath) {
  try {
    const raw = readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schemaVersion !== CURSOR_SCHEMA_VERSION ||
      !parsed.cursor ||
      !parsed.replayState ||
      !Array.isArray(parsed.replayState.pendingTail)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeCheckpointAtomic(cachePath, checkpoint) {
  const payload = JSON.stringify(checkpoint);
  const tmp = `${cachePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, payload, "utf8");
    renameSync(tmp, cachePath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      try {
        mkdirSync(dirname(cachePath), { recursive: true });
        writeFileSync(tmp, payload, "utf8");
        renameSync(tmp, cachePath);
        return;
      } catch {
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
    }
  }
}

function isAgyTranscriptFile(filePath, firstRecord) {
  if (firstRecord && typeof firstRecord.type === "string" && AGY_RECORD_TYPES.has(firstRecord.type)) {
    return true;
  }
  try {
    return readClaudeTranscript(filePath, { headerOnly: true }) === null;
  } catch {
    return false;
  }
}

/**
 * Evaluates PostInvocation language drift in O(delta) bytes using HLC-stamped incremental cursors.
 * Returns null when the transcript is not an Agy JSONL file (e.g. Claude format) so callers fall back safely.
 */
export function decideIncrementalHookAction({
  transcriptPath,
  dataDir = resolvePluginDataDir(),
  lastUserInput,
  maxDeltaBytes = COLD_FULL_SCAN_FALLBACK_BYTES,
  ...analyzerOptions
} = {}) {
  if (typeof transcriptPath !== "string" || transcriptPath.trim().length === 0) {
    return null;
  }
  const preferredPath = pickPreferredTranscriptPath(transcriptPath);
  if (!preferredPath) return null;

  const cachePath = resolveCursorCachePath(preferredPath, dataDir);
  const prev = readCheckpoint(cachePath);
  // Skip Claude-formatted transcripts via O(header) probe before reading the entire JSONL file.
  // Also defer cold-start scans of multi-MB pre-populated files to the bounded tail reader so
  // huge single-turn transcripts stay single-pass and well under hook latency budgets.
  if (!prev) {
    try {
      if (statSync(preferredPath).size > COLD_FULL_SCAN_FALLBACK_BYTES) {
        return null;
      }
      if (readClaudeTranscript(preferredPath, { headerOnly: true }) !== null) {
        return null;
      }
    } catch {
      return null;
    }
  }
  const delta = readIncrementalJsonl(preferredPath, prev?.cursor ?? null, {
    maxGenericLineBytes: MAX_GENERIC_PROBE_BYTES,
    keepGenericNeedle: PRE_TOOL_DENIAL_NEEDLE,
    maxDeltaBytes,
  });
  if (delta.overflow) {
    return null;
  }

  // If a reset swapped in a Claude-formatted file, bail out cleanly so the Claude pipeline handles it.
  if (delta.reset && delta.records.length > 0 && !isAgyTranscriptFile(preferredPath, delta.records[0])) {
    return null;
  }
  if (!prev && delta.records.length === 0 && delta.cursor.offset === 0) {
    return null;
  }

  const baseState = !prev || delta.reset ? createPostReplayState() : prev.replayState;
  let resultOrdinal = !prev || delta.reset ? 0 : (prev.resultOrdinal ?? 0);
  let recordIndex = !prev || delta.reset ? 0 : (prev.recordIndex ?? 0);
  const newSteps = [];

  for (const parsed of delta.records) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.type !== "string") {
      continue;
    }
    const idx = recordIndex;
    recordIndex += 1;
    let ordinal = -1;
    if (parsed.type === "PLANNER_RESPONSE" || parsed.type === "USER_INPUT") {
      resultOrdinal = 0;
    } else if (parsed.type === "GENERIC") {
      ordinal = resultOrdinal;
      resultOrdinal += 1;
      if (parsed.__skippedGeneric === true) {
        continue;
      }
    }
    const step = recordToStep(parsed, idx);
    if (!step) continue;
    if (step.type === "GENERIC" && ordinal >= 0) {
      step.resultOrdinal = ordinal;
    }
    newSteps.push(step);
  }

  if (newSteps.length > 0) {
    advancePostReplayState(baseState, newSteps, analyzerOptions);
  }

  const prevHlc = prev?.hlc ?? createHlc("hook");
  const nextHlc = delta.records.length > 0 || !prev || delta.reset ? tickHlc(prevHlc) : prevHlc;

  const checkpoint = {
    schemaVersion: CURSOR_SCHEMA_VERSION,
    transcriptPath: canonicalFilePath(preferredPath),
    cursor: delta.cursor,
    hlc: nextHlc,
    hlcFormatted: formatHlc(nextHlc),
    resultOrdinal,
    recordIndex,
    replayState: baseState,
  };
  writeCheckpointAtomic(cachePath, checkpoint);

  const decision = decideFromPostReplayState(baseState, {
    ...analyzerOptions,
    ...(typeof lastUserInput === "string" ? { lastUserInput } : {}),
  });

  const steps =
    baseState.latestUserStep && !baseState.pendingTail.some((step) => step?.type === "USER_INPUT")
      ? [baseState.latestUserStep, ...baseState.pendingTail]
      : baseState.pendingTail;

  // Preserve transcript_full.jsonl -> transcript.jsonl fallback when the preferred file only holds skipped GENERIC rows.
  const hasNonGeneric = steps.some((step) => step && step.type !== "GENERIC");
  if (!hasNonGeneric && resolveTranscriptCandidates(transcriptPath).length > 1) {
    return null;
  }

  return {
    decision,
    steps,
    totalSteps: baseState.totalSteps,
    hlc: nextHlc,
    hlcFormatted: checkpoint.hlcFormatted,
    bytesRead: delta.bytesRead,
    reset: delta.reset,
    cacheHit: Boolean(prev && !delta.reset),
  };
}
