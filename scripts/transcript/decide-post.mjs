import { evaluatePlannerResponse } from "../analyzer.mjs";
import { isExplicitEnglishOutputRequest } from "./english-request.mjs";
import { buildCorrectionMessage, parseDriftMarkerStep } from "./markers.mjs";
import { deniedToolCallIndexes, getToolCalls } from "./steps.mjs";
import {
  DEFAULT_COOLDOWN_INVOCATIONS,
  MAX_CONSECUTIVE_FAILED_THINKING,
  MAX_CONSECUTIVE_FAILED_UI,
  createFieldTracker,
  getActionableFields,
  isFieldCapped,
  resetFieldTracker,
} from "./trackers.mjs";
import { extractUiTextsFromToolCalls } from "./ui-extractor.mjs";

const FIELDS = ["thinking", "content", "ui"];

function evaluateStep(steps, plannerPos, analyzerOptions) {
  const step = steps[plannerPos];
  const deniedIndexes = deniedToolCallIndexes(steps, plannerPos);
  const effectiveToolCalls = getToolCalls(step).filter((_call, idx) => !deniedIndexes.has(idx));
  return evaluatePlannerResponse(
    {
      thinking: typeof step.thinking === "string" ? step.thinking : "",
      content: typeof step.content === "string" ? step.content : "",
      uiTexts: extractUiTextsFromToolCalls(effectiveToolCalls),
    },
    analyzerOptions,
  );
}

function scanLatestTurn(steps) {
  let plannerIdx = -1;
  let userIdx = -1;
  const trailingMarkers = [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (!step || typeof step !== "object") {
      continue;
    }
    if (plannerIdx === -1) {
      if (step.type === "USER_INPUT") {
        return { plannerIdx: -1, userIdx: i, trailingMarkers };
      }
      if (step.type === "PLANNER_RESPONSE") {
        plannerIdx = i;
        continue;
      }
      const marker = parseDriftMarkerStep(step);
      if (marker) {
        trailingMarkers.push(marker);
      }
    } else if (step.type === "USER_INPUT") {
      userIdx = i;
      break;
    }
  }
  return { plannerIdx, userIdx, trailingMarkers };
}

function markerTargets(parsedMarker, lastActionable, lastEffective) {
  if (parsedMarker.fields.length > 0) {
    return parsedMarker.fields;
  }
  if (lastActionable.length > 0) {
    return lastActionable;
  }
  if (lastEffective.length > 0) {
    return lastEffective;
  }
  return ["thinking", "content"];
}

export function createPostReplayState() {
  return {
    trackers: {
      thinking: createFieldTracker(),
      content: createFieldTracker(),
      ui: createFieldTracker(),
    },
    currentContentExempt: false,
    lastActionable: [],
    lastEffective: [],
    // Uncommitted tail starting at the latest PLANNER_RESPONSE (or trailing USER_INPUT/markers)
    // so ERROR_MESSAGE lookahead and deniedToolCallIndexes stay 100% identical to full replay.
    pendingTail: [],
    latestUserStep: null,
    latestUserContent: null,
    hasUserInput: false,
    totalSteps: 0,
  };
}

function foldCommittedSegment(state, steps, ctx) {
  const { caps, cooldownInvocations, analyzerOptions, cachedIdx = -1, cachedEval = null, latestUserIdx = -1, currentTurnContentExempt } = ctx;
  const { trackers } = state;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== "object") {
      continue;
    }
    if (step.type === "USER_INPUT") {
      state.currentContentExempt =
        i === latestUserIdx && currentTurnContentExempt !== undefined
          ? currentTurnContentExempt
          : isExplicitEnglishOutputRequest(step.content);
      continue;
    }

    const parsedMarker = parseDriftMarkerStep(step);
    if (parsedMarker) {
      if (parsedMarker.sourceHook === "PreToolUse") {
        continue;
      }
      for (const field of markerTargets(parsedMarker, state.lastActionable, state.lastEffective)) {
        const tracker = trackers[field];
        if (!tracker || isFieldCapped(field, tracker, caps)) {
          continue;
        }
        tracker.hasPendingMarker = true;
        tracker.markerFailed = false;
        tracker.responsesSinceMarker = 0;
      }
      state.lastActionable = [];
      state.lastEffective = [];
      continue;
    }

    if (step.type !== "PLANNER_RESPONSE") {
      continue;
    }

    if (steps[i + 1]?.type === "ERROR_MESSAGE") {
      for (const field of FIELDS) {
        const tracker = trackers[field];
        tracker.hasPendingMarker = false;
        tracker.markerFailed = false;
      }
      continue;
    }

    const evaluation = i === cachedIdx ? cachedEval : evaluateStep(steps, i, analyzerOptions);
    const effectiveDrifted = [];
    for (const field of FIELDS) {
      const tracker = trackers[field];
      if (tracker.hasPendingMarker) {
        tracker.responsesSinceMarker += 1;
      }
      if (field === "content" && state.currentContentExempt) {
        continue;
      }
      const status = evaluation[field].status;
      if (status === "korean") {
        resetFieldTracker(tracker);
      } else if (status === "drifted") {
        effectiveDrifted.push(field);
        if (tracker.hasPendingMarker && !tracker.markerFailed) {
          tracker.markerFailed = true;
          tracker.consecutiveFailed += 1;
        }
      }
    }
    state.lastEffective = effectiveDrifted;
    state.lastActionable = getActionableFields(effectiveDrifted, trackers, cooldownInvocations, caps);
  }
}

export function advancePostReplayState(state, newSteps, options = {}) {
  const {
    cooldownInvocations = DEFAULT_COOLDOWN_INVOCATIONS,
    maxConsecutiveFailedThinking = MAX_CONSECUTIVE_FAILED_THINKING,
    maxConsecutiveFailedUi = MAX_CONSECUTIVE_FAILED_UI,
    ...analyzerOptions
  } = options;
  const caps = { maxConsecutiveFailedThinking, maxConsecutiveFailedUi };
  const combined = [...state.pendingTail, ...newSteps];
  state.totalSteps += newSteps.length;

  for (const step of newSteps) {
    if (step?.type === "USER_INPUT") {
      state.hasUserInput = true;
      state.latestUserStep = step;
      state.latestUserContent = typeof step.content === "string" ? step.content : "";
    }
  }

  // Keep from the latest boundary (latest USER_INPUT or latest PLANNER_RESPONSE) in pendingTail
  // so lookahead for ERROR_MESSAGE, PreToolUse denials, and lastUserInput override stays exact.
  let splitIdx = -1;
  for (let i = combined.length - 1; i >= 0; i -= 1) {
    const t = combined[i]?.type;
    if (t === "USER_INPUT") {
      splitIdx = i;
      break;
    }
    if (t === "PLANNER_RESPONSE") {
      splitIdx = i;
      break;
    }
  }

  if (splitIdx > 0) {
    const committed = combined.slice(0, splitIdx);
    foldCommittedSegment(state, committed, { caps, cooldownInvocations, analyzerOptions });
    state.pendingTail = combined.slice(splitIdx);
  } else {
    state.pendingTail = combined;
  }
  return state;
}

export function decideFromPostReplayState(state, options = {}) {
  const {
    cooldownInvocations = DEFAULT_COOLDOWN_INVOCATIONS,
    maxConsecutiveFailedThinking = MAX_CONSECUTIVE_FAILED_THINKING,
    maxConsecutiveFailedUi = MAX_CONSECUTIVE_FAILED_UI,
    lastUserInput,
    ...analyzerOptions
  } = options;
  const tail = state.pendingTail;
  if (!Array.isArray(tail) || tail.length === 0) {
    return { action: "noop", reason: "no_planner_response" };
  }

  const { plannerIdx, userIdx, trailingMarkers } = scanLatestTurn(tail);
  if (plannerIdx === -1) {
    return { action: "noop", reason: "no_planner_response" };
  }
  if (trailingMarkers.some(coversAllFields)) {
    return { action: "noop", reason: "already_covered" };
  }

  const latestStep = tail[plannerIdx];
  const hasLastUserInput = typeof lastUserInput === "string" && lastUserInput.trim().length > 0;
  const contentExempt = hasLastUserInput
    ? isExplicitEnglishOutputRequest(lastUserInput)
    : userIdx !== -1
      ? isExplicitEnglishOutputRequest(tail[userIdx].content)
      : state.hasUserInput
        ? isExplicitEnglishOutputRequest(state.latestUserContent)
        : false;
  const latestEval = evaluateStep(tail, plannerIdx, analyzerOptions);
  const drifted = (latestEval.kind === "drifted" ? latestEval.driftedFields : []).filter(
    (field) => !(field === "content" && contentExempt),
  );

  const coveredFields = new Set(
    trailingMarkers.filter((marker) => marker.sourceHook !== "PreToolUse").flatMap((marker) => marker.fields),
  );
  const uncovered = drifted.filter((field) => !coveredFields.has(field));
  if (uncovered.length === 0) {
    return trailingMarkers.length > 0 ? { action: "noop", reason: "already_covered" } : { action: "noop", reason: "ok" };
  }

  const caps = { maxConsecutiveFailedThinking, maxConsecutiveFailedUi };
  const snapshot = structuredClone(state);
  if (userIdx === -1 && hasLastUserInput) {
    snapshot.currentContentExempt = contentExempt;
  }
  foldCommittedSegment(snapshot, tail, {
    caps,
    cooldownInvocations,
    analyzerOptions,
    cachedIdx: plannerIdx,
    cachedEval: latestEval,
    latestUserIdx: userIdx,
    currentTurnContentExempt: hasLastUserInput ? contentExempt : undefined,
  });

  const actionableFields = getActionableFields(uncovered, snapshot.trackers, cooldownInvocations, caps);
  if (actionableFields.length === 0) {
    if (uncovered.every((field) => isFieldCapped(field, snapshot.trackers[field], caps))) {
      if (uncovered.length === 1 && uncovered[0] === "thinking") {
        return { action: "noop", reason: "thinking_cap_reached" };
      }
      if (uncovered.length === 1 && uncovered[0] === "ui") {
        return { action: "noop", reason: "ui_cap_reached" };
      }
      return { action: "noop", reason: "cap_reached" };
    }
    return { action: "noop", reason: "cooldown_active" };
  }

  return {
    action: "inject",
    stepIndex: latestStep.stepIndex,
    driftedFields: actionableFields,
    message: buildCorrectionMessage(actionableFields),
  };
}

function replayTrackers(steps, ctx) {
  const state = createPostReplayState();
  if (ctx.latestUserIdx === -1 && ctx.currentTurnContentExempt !== undefined) {
    state.currentContentExempt = ctx.currentTurnContentExempt;
  }
  foldCommittedSegment(state, steps, ctx);
  return state.trackers;
}

function coversAllFields(marker) {
  return marker.fields.length === 0;
}

export function decideHookAction(steps, options = {}) {
  const {
    cooldownInvocations = DEFAULT_COOLDOWN_INVOCATIONS,
    maxConsecutiveFailedThinking = MAX_CONSECUTIVE_FAILED_THINKING,
    maxConsecutiveFailedUi = MAX_CONSECUTIVE_FAILED_UI,
    lastUserInput,
    ...analyzerOptions
  } = options;

  if (!Array.isArray(steps) || steps.length === 0) {
    return { action: "noop", reason: "no_planner_response" };
  }

  const { plannerIdx, userIdx, trailingMarkers } = scanLatestTurn(steps);
  if (plannerIdx === -1) {
    return { action: "noop", reason: "no_planner_response" };
  }
  if (trailingMarkers.some(coversAllFields)) {
    return { action: "noop", reason: "already_covered" };
  }

  const latestStep = steps[plannerIdx];
  const hasLastUserInput = typeof lastUserInput === "string" && lastUserInput.trim().length > 0;
  const contentExempt = hasLastUserInput
    ? isExplicitEnglishOutputRequest(lastUserInput)
    : userIdx !== -1
      ? isExplicitEnglishOutputRequest(steps[userIdx].content)
      : false;
  const latestEval = evaluateStep(steps, plannerIdx, analyzerOptions);
  const drifted = (latestEval.kind === "drifted" ? latestEval.driftedFields : []).filter(
    (field) => !(field === "content" && contentExempt),
  );

  const coveredFields = new Set(
    trailingMarkers.filter((marker) => marker.sourceHook !== "PreToolUse").flatMap((marker) => marker.fields),
  );
  const uncovered = drifted.filter((field) => !coveredFields.has(field));
  if (uncovered.length === 0) {
    return trailingMarkers.length > 0 ? { action: "noop", reason: "already_covered" } : { action: "noop", reason: "ok" };
  }

  const caps = { maxConsecutiveFailedThinking, maxConsecutiveFailedUi };
  const trackers = replayTrackers(steps, {
    caps,
    cooldownInvocations,
    analyzerOptions,
    cachedIdx: plannerIdx,
    cachedEval: latestEval,
    latestUserIdx: userIdx,
    currentTurnContentExempt: hasLastUserInput ? contentExempt : undefined,
  });

  const actionableFields = getActionableFields(uncovered, trackers, cooldownInvocations, caps);
  if (actionableFields.length === 0) {
    if (uncovered.every((field) => isFieldCapped(field, trackers[field], caps))) {
      if (uncovered.length === 1 && uncovered[0] === "thinking") {
        return { action: "noop", reason: "thinking_cap_reached" };
      }
      if (uncovered.length === 1 && uncovered[0] === "ui") {
        return { action: "noop", reason: "ui_cap_reached" };
      }
      return { action: "noop", reason: "cap_reached" };
    }
    return { action: "noop", reason: "cooldown_active" };
  }

  return {
    action: "inject",
    stepIndex: latestStep.stepIndex,
    driftedFields: actionableFields,
    message: buildCorrectionMessage(actionableFields),
  };
}
