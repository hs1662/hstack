// hstack v1.0 DR-03 Core: Asymmetric-Noise Bayesian Adaptive Group Testing Integrator,
// Lexicographic Vector Lyapunov Convergence Controller, Limit-Cycle Detector, and Co-Design Merge.

import { covers } from "../graph/admission.mjs";
import { areScopesOrthogonal, computeUnitScope } from "./semantic-scope.mjs";

const DEFAULT_PRIORS = Object.freeze({
  alpha: 0.08, // P(red | clean): flaky false failure
  beta: 0.005, // P(green | buggy): flaky false pass
  priorClean: 0.2,
  priorSingle: 0.55,
  priorPair: 0.22,
  priorMulti: 0.03,
  maxPairs: 120,
});

function buildHypotheses(n, priors) {
  const hypotheses = [{ id: "clean", kind: "clean_flake", members: [], weight: priors.priorClean }];
  if (n > 0) {
    const perSingle = priors.priorSingle / n;
    for (let i = 0; i < n; i += 1) {
      hypotheses.push({ id: `s:${i}`, kind: "single", members: [i], weight: perSingle });
    }
  }
  const pairCount = (n * (n - 1)) / 2;
  if (pairCount > 0 && pairCount <= priors.maxPairs) {
    const perPair = priors.priorPair / pairCount;
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        hypotheses.push({ id: `p:${i},${j}`, kind: "interaction", members: [i, j], weight: perPair });
      }
    }
  }
  hypotheses.push({ id: "multi", kind: "multi", members: [], weight: priors.priorMulti });

  const sum = hypotheses.reduce((acc, h) => acc + h.weight, 0);
  if (!Number.isFinite(sum) || sum <= 0) {
    throw new RangeError("prior weights must be finite and have a positive sum");
  }
  return hypotheses.map((h) => ({
    id: h.id,
    kind: h.kind,
    members: h.members,
    prob: h.weight / sum,
  }));
}

function isSubsetBuggy(hypothesis, subsetSet) {
  if (hypothesis.kind === "clean_flake") return false;
  if (hypothesis.kind === "single") return subsetSet.has(hypothesis.members[0]);
  if (hypothesis.kind === "interaction") {
    return subsetSet.has(hypothesis.members[0]) && subsetSet.has(hypothesis.members[1]);
  }
  // Multi-fault fallback: more likely buggy as subset grows (at least 2 members).
  return subsetSet.size >= 2;
}

function redLikelihood(hypothesis, subsetSet, alpha, beta) {
  return isSubsetBuggy(hypothesis, subsetSet) ? 1 - beta : alpha;
}

export function createBelief(n, customPriors = {}) {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError("n must be a non-negative safe integer");
  }
  const priors = { ...DEFAULT_PRIORS, ...customPriors };
  for (const [k, v] of [["alpha", priors.alpha], ["beta", priors.beta]]) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new RangeError(`${k} must be a finite probability in [0, 1]`);
    }
  }
  for (const k of ["priorClean", "priorSingle", "priorPair", "priorMulti"]) {
    if (typeof priors[k] !== "number" || !Number.isFinite(priors[k]) || priors[k] < 0) {
      throw new RangeError(`${k} must be a finite non-negative number`);
    }
  }
  return {
    size: n,
    alpha: priors.alpha,
    beta: priors.beta,
    hypotheses: buildHypotheses(n, priors),
    probes: [],
  };
}

export function updateBelief(belief, subset, outcome) {
  if (outcome !== "red" && outcome !== "green") {
    throw new RangeError(`invalid outcome: ${outcome}`);
  }
  const subsetSet = new Set(subset);
  let total = 0;
  const unnormalized = belief.hypotheses.map((h) => {
    const pRed = redLikelihood(h, subsetSet, belief.alpha, belief.beta);
    const like = outcome === "red" ? pRed : 1 - pRed;
    const post = h.prob * like;
    total += post;
    return { ...h, prob: post };
  });

  // Prevent numerical underflow collapse by falling back to uniform if total === 0.
  const normalized =
    total > 0
      ? unnormalized.map((h) => ({ ...h, prob: h.prob / total }))
      : belief.hypotheses.map((h) => ({ ...h, prob: 1 / belief.hypotheses.length }));

  return {
    ...belief,
    hypotheses: normalized,
    probes: [...belief.probes, { subset: [...subsetSet].sort((a, b) => a - b), outcome }],
  };
}

export function entropyBits(belief) {
  let h = 0;
  for (const item of belief.hypotheses) {
    if (item.prob > 1e-15) {
      h -= item.prob * Math.log2(item.prob);
    }
  }
  return h;
}

function closureOf(deps, subset) {
  if (!deps) return [...new Set(subset)].sort((a, b) => a - b);
  const seen = new Set();
  const stack = [...subset];
  while (stack.length > 0) {
    const i = stack.pop();
    if (!seen.has(i)) {
      seen.add(i);
      for (const dep of deps[i] ?? []) stack.push(dep);
    }
  }
  return [...seen].sort((a, b) => a - b);
}

function candidateSubsets(belief, maxCandidates, deps = null) {
  const n = belief.size;
  const seen = new Set();
  const list = [];
  const push = (arr) => {
    const sorted = closureOf(deps, arr);
    const key = sorted.join(",");
    if (seen.has(key)) return;
    seen.add(key);
    list.push(sorted);
  };

  // Baseline, full set, singletons, prefixes, and halving splits.
  push([]);
  push(Array.from({ length: n }, (_, i) => i));
  for (let i = 0; i < n; i += 1) push([i]);
  for (let k = 1; k < n; k += 1) {
    push(Array.from({ length: k }, (_, i) => i));
    push(Array.from({ length: n - k }, (_, i) => k + i));
  }
  // Stride / parity group tests (classic group-testing pooling patterns).
  push(Array.from({ length: n }, (_, i) => i).filter((i) => i % 2 === 0));
  push(Array.from({ length: n }, (_, i) => i).filter((i) => i % 2 === 1));
  push(Array.from({ length: n }, (_, i) => i).filter((i) => (i & 2) === 0));
  push(Array.from({ length: n }, (_, i) => i).filter((i) => (i & 2) !== 0));

  // Top-probability hypotheses and their pairs/complements for interaction disambiguation.
  const ranked = [...belief.hypotheses].sort((a, b) => b.prob - a.prob).slice(0, 12);
  for (const hyp of ranked) {
    if (hyp.members.length > 0) {
      push(hyp.members);
      push(Array.from({ length: n }, (_, i) => i).filter((i) => !hyp.members.includes(i)));
    }
  }

  return list.slice(0, maxCandidates);
}

export function expectedInformationGain(belief, subset) {
  const subsetSet = new Set(subset);
  let pRed = 0;
  for (const h of belief.hypotheses) {
    pRed += h.prob * redLikelihood(h, subsetSet, belief.alpha, belief.beta);
  }
  const pGreen = Math.max(0, 1 - pRed);
  const currentH = entropyBits(belief);
  const postRedH = pRed > 1e-12 ? entropyBits(updateBelief(belief, subset, "red")) : 0;
  const postGreenH = pGreen > 1e-12 ? entropyBits(updateBelief(belief, subset, "green")) : 0;
  return Math.max(0, currentH - (pRed * postRedH + pGreen * postGreenH));
}

export function selectNextProbe(belief, { maxCandidates = 64, deps = null } = {}) {
  const candidates = candidateSubsets(belief, maxCandidates, deps);
  let bestSubset = [];
  let bestEig = -1;
  for (const subset of candidates) {
    const eig = expectedInformationGain(belief, subset);
    if (eig > bestEig + 1e-12 || (Math.abs(eig - bestEig) <= 1e-12 && subset.length < bestSubset.length)) {
      bestEig = eig;
      bestSubset = subset;
    }
  }
  return { subset: bestSubset, eig: Number(bestEig.toFixed(6)) };
}

export function diagnoseBelief(belief, { confidenceThreshold = 0.9 } = {}) {
  let top = belief.hypotheses[0];
  let second = { prob: 0 };
  for (const h of belief.hypotheses) {
    if (h.prob > top.prob) {
      second = top;
      top = h;
    } else if (h !== top && h.prob > second.prob) {
      second = h;
    }
  }
  return {
    status: top.prob >= confidenceThreshold ? "resolved" : "uncertain",
    kind: top.kind,
    blamed: [...top.members],
    confidence: Number(top.prob.toFixed(6)),
    margin: Number((top.prob - second.prob).toFixed(6)),
    entropy: Number(entropyBits(belief).toFixed(6)),
    probeCount: belief.probes.length,
  };
}

// --- Lexicographic Vector Lyapunov Convergence Controller ---

export function computeVectorPotential(round) {
  const unaccepted = Number.isFinite(round.unaccepted) ? round.unaccepted : Number(round.v ?? 0);
  const failingAssertions = Number.isFinite(round.failingAssertions) ? round.failingAssertions : 0;
  const conflictEdges = Number.isFinite(round.conflictEdges) ? round.conflictEdges : 0;
  const errorClasses = Number.isFinite(round.errorClasses) ? round.errorClasses : 0;
  return [unaccepted, failingAssertions, conflictEdges, errorClasses];
}

export function compareLex(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

export function roundPhaseSignature(round) {
  const diffKey = String(round.astDiffDigest ?? "");
  const sigs = [...new Set(round.errorSignatures ?? [])].sort();
  if (!diffKey && sigs.length === 0) return null;
  return JSON.stringify([diffKey, sigs]);
}

export function detectLimitCycle(rounds) {
  if (rounds.length < 2) return { detected: false, matchedRound: -1 };
  const currentSig = roundPhaseSignature(rounds.at(-1));
  if (!currentSig) return { detected: false, matchedRound: -1 };
  for (let i = 0; i < rounds.length - 1; i += 1) {
    if (roundPhaseSignature(rounds[i]) === currentSig) {
      return { detected: true, matchedRound: i };
    }
  }
  return { detected: false, matchedRound: -1 };
}

export function decideVectorRound(
  rounds,
  limits = { maxRounds: 6, maxMergeDepth: 2 },
) {
  const k = rounds.length - 1;
  const cur = rounds[k];
  const vector = computeVectorPotential(cur);

  if (cur.runStatus === "completed") {
    return { decision: "land", vector };
  }
  if ((cur.terminal?.length ?? 0) > 0) {
    return { decision: "stop", reason: "terminal_state", vector };
  }

  // Interaction failure triggers co-design node merge rewrite instead of ping-pong single repairs.
  const interactions = cur.interactionPairs ?? [];
  const mergeDepth = cur.mergeDepth ?? 0;
  if (interactions.length > 0 && mergeDepth < (limits.maxMergeDepth ?? 2)) {
    return {
      decision: "co_design_merge",
      reason: "interaction_rewrite",
      pairs: interactions.map((pair) => [...pair]),
      vector,
    };
  }

  const cycle = detectLimitCycle(rounds);
  if (cycle.detected) {
    return {
      decision: "stop",
      reason: "limit_cycle",
      matchedRound: cycle.matchedRound,
      vector,
    };
  }

  if (k >= (limits.maxRounds ?? 6)) {
    return { decision: "stop", reason: "max_rounds", vector };
  }

  if (k >= 1) {
    const prevVector = computeVectorPotential(rounds[k - 1]);
    if (compareLex(vector, prevVector) >= 0) {
      return { decision: "stop", reason: "lyapunov_non_decreasing", vector, prevVector };
    }
  }

  const units = (cur.repairable ?? []).map((item) =>
    typeof item === "string" ? item : item.logicalId,
  );
  if (units.length === 0) {
    return { decision: "stop", reason: "no_repairable_units", vector };
  }

  return { decision: "repair", units, vector };
}

// --- Speculative Partial-Order Integration Lattice Planner ---

function pathsOverlap(a = [], b = []) {
  return a.some((x) => b.some((y) => covers(x, y) || covers(y, x)));
}

export function planPartialOrderWaves(nodes, { scopesByFile = null, importGraph = null } = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return {
      waves: [],
      totalNodes: 0,
      totalWaves: 0,
      legacySerialSteps: 0,
      speculativeGateRuns: 0,
      theoreticalGateReductionPct: 0,
    };
  }

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const semanticById = new Map();
  if (scopesByFile && importGraph) {
    for (const node of nodes) {
      semanticById.set(node.id, computeUnitScope(node, scopesByFile, importGraph));
    }
  }

  // Transitive dependency map among provided nodes.
  const depSet = new Map();
  for (const node of nodes) {
    const seen = new Set();
    const stack = [...(node.dependsOn ?? [])];
    while (stack.length > 0) {
      const id = stack.pop();
      if (!byId.has(id) || seen.has(id)) continue;
      seen.add(id);
      for (const parent of byId.get(id).dependsOn ?? []) stack.push(parent);
    }
    depSet.set(node.id, seen);
  }

  const conflicts = (a, b) => {
    if (depSet.get(a.id)?.has(b.id) || depSet.get(b.id)?.has(a.id)) return true;
    if (pathsOverlap(a.writeScope, b.writeScope)) return true;
    if (pathsOverlap(a.writeScope, b.readScope) || pathsOverlap(b.writeScope, a.readScope)) return true;
    if (semanticById.has(a.id) && semanticById.has(b.id)) {
      const ortho = areScopesOrthogonal(semanticById.get(a.id), semanticById.get(b.id));
      if (!ortho.orthogonal) return true;
    }
    return false;
  };

  const remaining = new Set(nodes.map((n) => n.id));
  const placed = new Set();
  const waves = [];

  while (remaining.size > 0) {
    const ready = [...remaining]
      .map((id) => byId.get(id))
      .filter((n) => (n.dependsOn ?? []).every((d) => !byId.has(d) || placed.has(d)))
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    // Guard against cyclic inputs by picking at least the first remaining node.
    const candidates = ready.length > 0 ? ready : [byId.get([...remaining][0])];
    const waveNodes = [];
    for (const candidate of candidates) {
      if (waveNodes.every((chosen) => !conflicts(chosen, candidate))) {
        waveNodes.push(candidate);
      }
    }

    const lanesByGate = new Map();
    for (const node of waveNodes) {
      const gateKey = node.flaky ? `flaky:${node.id}` : String(node.gateKey ?? "default");
      const lane = lanesByGate.get(gateKey) ?? { gateKey, nodeIds: [], batchable: !node.flaky };
      lane.nodeIds.push(node.id);
      lanesByGate.set(gateKey, lane);
      remaining.delete(node.id);
      placed.add(node.id);
    }

    waves.push({
      index: waves.length,
      lanes: [...lanesByGate.values()],
    });
  }

  const totalNodes = nodes.length;
  const speculativeGateRuns = waves.reduce((sum, w) => sum + w.lanes.length, 0);
  const theoreticalGateReductionPct =
    totalNodes > 0 ? Number((((totalNodes - speculativeGateRuns) / totalNodes) * 100).toFixed(1)) : 0;

  return {
    waves,
    totalNodes,
    totalWaves: waves.length,
    legacySerialSteps: totalNodes,
    speculativeGateRuns,
    theoreticalGateReductionPct,
  };
}
