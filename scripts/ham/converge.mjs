import {
  compareLex,
  computeVectorPotential,
  decideVectorRound,
  detectLimitCycle,
} from '../v1/bayesian-integrator.mjs';

export { compareLex, computeVectorPotential, decideVectorRound, detectLimitCycle };

const repairableStates = new Set(['failed_logic', 'held_conflict']);
const terminalStates = new Set(['held_integration', 'held_blocked', 'held_infra', 'held_flaky']);
const pathSet = paths => [...new Set(paths ?? [])].sort();
const hasVectorSignal = round =>
  round != null && (
    Number.isFinite(round.failingAssertions) ||
    Number.isFinite(round.conflictEdges) ||
    Number.isFinite(round.errorClasses)
  );

export function failureFingerprint(node) {
  return JSON.stringify([node.heldReason ?? null, node.exitCode ?? null, node.signal ?? null,
    node.timedOut ?? null, pathSet(node.conflictPaths)]);
}

export function isStuck(node, rounds) {
  const previous = rounds.at(-2)?.repairable.find(n => n.logicalId === node.logicalId);
  return previous !== undefined && failureFingerprint(previous) === failureFingerprint(node);
}

export function decideRound(rounds, limits = { maxRounds: 3 }) {
  const k = rounds.length - 1;
  const cur = rounds[k];
  if (cur.runStatus === 'completed') return { decision: 'land' };
  if (cur.terminal.length > 0) return { decision: 'stop', reason: 'terminal_state' };
  const maxMergeDepth = limits.maxMergeDepth ?? 2;
  if (Array.isArray(cur.interactionPairs) && cur.interactionPairs.length > 0 && (cur.mergeDepth ?? 0) < maxMergeDepth) {
    return {
      decision: 'co_design_merge',
      reason: 'interaction_rewrite',
      pairs: cur.interactionPairs.map(pair => [...pair]),
    };
  }
  const cycle = detectLimitCycle(rounds);
  if (cycle.detected) return { decision: 'stop', reason: 'limit_cycle', matchedRound: cycle.matchedRound };
  if (k >= (limits.maxRounds ?? 3)) return { decision: 'stop', reason: 'max_rounds' };
  if (k >= 1) {
    const prev = rounds[k - 1];
    if (hasVectorSignal(cur) || hasVectorSignal(prev)) {
      if (compareLex(computeVectorPotential(cur), computeVectorPotential(prev)) >= 0) {
        return { decision: 'stop', reason: 'not_decreasing' };
      }
    } else if (cur.v >= prev.v) {
      return { decision: 'stop', reason: 'not_decreasing' };
    }
  }
  const targets = cur.repairable.filter(n => !isStuck(n, rounds));
  if (targets.length === 0) return { decision: 'stop', reason: 'stuck' };
  return { decision: 'repair', units: targets.map(n => n.logicalId) };
}

export function attachVectorTelemetry(round, { state = null, receipts = [], logs = [] } = {}) {
  const pairSet = new Map();
  for (const receipt of receipts) {
    if (receipt?.reason !== 'ERR_BATCH_INTERACTION') continue;
    const rawPairs = Array.isArray(receipt.interactionPairs) && receipt.interactionPairs.length > 0
      ? receipt.interactionPairs
      : Array.isArray(receipt.failureSet) && receipt.failureSet.length >= 2
        ? [receipt.failureSet]
        : [];
    for (const pair of rawPairs) {
      const logical = [...new Set(pair.map(id => state?.nodes?.[id]?.logicalId ?? id))].sort();
      if (logical.length >= 2) pairSet.set(logical.join('\0'), logical);
    }
  }
  if (pairSet.size > 0) {
    round.interactionPairs = [...pairSet.values()];
  }
  if (state?.nodes) {
    let maxDepth = 0;
    for (const n of Object.values(state.nodes)) {
      if (n.status === 'superseded_by_repair') continue;
      if (Number.isSafeInteger(n.mergeDepth) && n.mergeDepth > maxDepth) maxDepth = n.mergeDepth;
    }
    if (maxDepth > 0 || pairSet.size > 0) round.mergeDepth = maxDepth;
  }
  let failingAssertions = 0;
  let hasAssertions = false;
  const errorSigs = new Set();
  for (const log of logs) {
    if (Number.isFinite(log?.failingAssertions)) {
      failingAssertions += log.failingAssertions;
      hasAssertions = true;
    }
    if (Array.isArray(log?.errorSignatures)) {
      for (const sig of log.errorSignatures) errorSigs.add(String(sig));
    }
  }
  if (hasAssertions) round.failingAssertions = failingAssertions;
  if (errorSigs.size > 0) {
    round.errorSignatures = [...errorSigs].sort();
    round.errorClasses = round.errorSignatures.length;
  }
  return round;
}

export function summarizeRound(runState) {
  const summary = { runStatus: runState.status, v: 0, repairable: [], terminal: [] };
  for (const n of Object.values(runState.nodes)) {
    if (n.status === 'superseded_by_repair') continue;
    if (n.required !== false && n.status !== 'accepted') summary.v++;
    const repairable = repairableStates.has(n.status) && (n.repairDepth ?? 0) < 2;
    if (!repairable && !terminalStates.has(n.status)) continue;
    // Status stores gate evidence by URI, not by value. The caller can attach
    // measured fields to the summary before comparing or persisting the round.
    const item = { logicalId: n.logicalId, heldReason: n.heldReason ?? n.attempt?.failureClass ?? null,
      exitCode: null, signal: null, timedOut: null, conflictPaths: pathSet(n.conflict?.paths) };
    (repairable ? summary.repairable : summary.terminal).push(item);
  }
  return summary;
}
