// Pure batch bisection (SSOT 4.7) + DR-03 Bayesian noisy adaptive group testing mode.
// No I/O, no git. A set is a sorted index array; its key is set.join(","), "" being the baseline.
import { createBelief, diagnoseBelief, selectNextProbe, updateBelief } from "../v1/bayesian-integrator.mjs";

export const key = set => set.join(",");

export function closure(deps, set) {
  const seen = new Set(), stack = [...set];
  while (stack.length) {
    const i = stack.pop();
    if (!seen.has(i)) { seen.add(i); stack.push(...(deps[i] ?? [])); }
  }
  return [...seen].sort((a, b) => a - b);
}

class Need extends Error {
  constructor(probe) { super("verdict needed"); this.probe = probe; }
}

/** AIMD (SSOT 4.7): [next B, next green streak] after one top-level candidate. */
export const aimd = (size, streak, green, { Bmax, K }) => !green ? [1, 0] : streak + 1 >= K ? [Math.min(Bmax, 2 * size), 0] : [size, streak + 1];

const subset = (a, b) => a.every(i => b.includes(i));

export function decideBayesian({
  size,
  deps = {},
  records = null,
  verdicts = {},
  budget = 3 * size,
  alpha = 0.08,
  beta = 0.005,
  confidenceThreshold = 0.9,
}) {
  const range = n => Array.from({ length: n }, (_, i) => i);
  const full = range(size);
  const unresolved = (cause, bayesian) => ({
    outcome: "unresolved", publish: 0, blame: full, cause, ...(bayesian && { bayesian }),
  });

  const history = Array.isArray(records)
    ? records.map(r => ({ members: [...r.members].sort((a, b) => a - b), verdict: r.verdict }))
    : Object.entries(verdicts).map(([k, verdict]) => ({
        members: k === "" ? [] : k.split(",").map(Number),
        verdict,
      }));

  if (history.some(r => r.verdict === "error")) return unresolved("error");

  let belief = createBelief(size, { alpha, beta });
  // Initial top-level batch failure that triggered bisection.
  belief = updateBelief(belief, full, "red");
  for (const rec of history) {
    if (rec.verdict === "green" || rec.verdict === "red") {
      belief = updateBelief(belief, rec.members, rec.verdict);
    }
  }

  // Track latest observed verdict per subset key to preserve safety invariants on publish.
  const latestByKey = new Map();
  for (const rec of history) {
    latestByKey.set(key(rec.members), rec.verdict);
  }
  const longestGreenPrefix = limit => {
    for (let j = limit; j > 0; j -= 1) {
      if (latestByKey.get(key(range(j))) === "green") return j;
    }
    return 0;
  };

  const hasDeps = Object.values(deps ?? {}).some(list => Array.isArray(list) && list.length > 0);
  const rawDiag = diagnoseBelief(belief, { confidenceThreshold });
  let diag = rawDiag;
  if (hasDeps) {
    // Under dependency constraints, hypotheses with identical dependency closure (e.g. s:3 and p:1,3 when 3->1)
    // are observationally equivalent; aggregate posterior mass by blame equivalence class.
    const groups = new Map();
    for (const h of belief.hypotheses) {
      if (h.kind === "clean_flake" || h.kind === "multi") {
        const g = groups.get(h.kind) ?? { kind: h.kind, blamed: [], prob: 0 };
        g.prob += h.prob;
        groups.set(h.kind, g);
      } else {
        const closed = closure(deps, h.members);
        const gk = `blame:${key(closed)}`;
        const g = groups.get(gk) ?? {
          kind: closed.length === 1 ? "single" : "interaction",
          blamed: closed,
          prob: 0,
        };
        g.prob += h.prob;
        groups.set(gk, g);
      }
    }
    const ranked = [...groups.values()].sort((a, b) => b.prob - a.prob);
    const top = ranked[0];
    const second = ranked[1] ?? { prob: 0 };
    diag = {
      status: top.prob >= confidenceThreshold ? "resolved" : "uncertain",
      kind: top.kind,
      blamed: [...top.blamed],
      confidence: Number(top.prob.toFixed(6)),
      margin: Number((top.prob - second.prob).toFixed(6)),
      entropy: rawDiag.entropy,
      probeCount: rawDiag.probeCount,
    };
  }
  const overBudget = history.length >= budget;

  if (diag.status === "resolved") {
    if (diag.kind === "clean_flake") {
      // Safety invariant: require the latest full-batch observation to be green before clean_flake publish.
      if (latestByKey.get(key(full)) === "green") {
        return { outcome: "clean_flake", publish: size, blame: [], bayesian: diag };
      }
      if (!overBudget) return { probe: full, bayesian: diag };
      return unresolved("budget", diag);
    }
    if (diag.kind === "single") {
      const blame = closure(deps, diag.blamed);
      const outcome = blame.length === 1 ? "culprit" : "interaction";
      const publish = longestGreenPrefix(Math.min(...blame));
      return { outcome, publish, blame, bayesian: diag };
    }
    if (diag.kind === "interaction") {
      const blame = closure(deps, diag.blamed);
      const publish = longestGreenPrefix(Math.min(...blame));
      return { outcome: "interaction", publish, blame, bayesian: diag };
    }
    return unresolved("multi", diag);
  }

  if (overBudget) {
    if (diag.confidence >= 0.75 && diag.margin >= 0.35) {
      if (diag.kind === "clean_flake" && latestByKey.get(key(full)) === "green") {
        return { outcome: "clean_flake", publish: size, blame: [], bayesian: diag };
      }
      if (diag.kind === "single") {
        const blame = closure(deps, diag.blamed);
        return { outcome: blame.length === 1 ? "culprit" : "interaction", publish: longestGreenPrefix(Math.min(...blame)), blame, bayesian: diag };
      }
      if (diag.kind === "interaction") {
        const blame = closure(deps, diag.blamed);
        return { outcome: "interaction", publish: longestGreenPrefix(Math.min(...blame)), blame, bayesian: diag };
      }
    }
    return unresolved("budget", diag);
  }

  const next = selectNextProbe(belief, { deps });
  return { probe: next.subset, bayesian: diag };
}

export function decide({
  size,
  deps = {},
  verdicts,
  budget = 3 * size,
  mode = "deterministic",
  records = null,
  alpha = 0.08,
  beta = 0.005,
  confidenceThreshold = 0.9,
}) {
  if (mode === "bayesian") {
    return decideBayesian({ size, deps, records, verdicts, budget, alpha, beta, confidenceThreshold });
  }
  const range = n => Array.from({ length: n }, (_, i) => i), full = range(size);
  const known = { ...verdicts, [key(full)]: "red" };
  const unresolved = cause => ({ outcome: "unresolved", publish: 0, blame: full, cause });
  const sets = Object.entries(known).map(([k, verdict]) => ({ set: k === "" ? [] : k.split(",").map(Number), verdict }));
  if (sets.some(s => s.verdict === "error")) return unresolved("error");
  const green = sets.filter(s => s.verdict === "green");
  if (sets.some(s => s.verdict === "red" && green.some(g => subset(s.set, g.set)))) return unresolved("non-monotone");
  const ask = set => {
    const closed = closure(deps, set), verdict = known[key(closed)];
    if (verdict !== undefined) return verdict;
    if (Object.keys(verdicts).filter(k => k !== "").length >= budget) throw Object.assign(new Need(closed), { over: true });
    throw new Need(closed);
  };
  // Longest recorded-green prefix at or below `limit`; 0 (the green baseline) when none is recorded.
  const published = limit => { for (let j = limit; j > 0; j--) if (known[key(range(j))] === "green") return j; return 0; };
  try {
    if (ask([]) === "red") return { outcome: "baseline", publish: 0, blame: [] };
    let lo = 0, hi = size;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (ask(range(mid)) === "green") lo = mid; else hi = mid;
    }
    const c = lo, result = (outcome, blame) => ({ outcome, blame, publish: Math.min(c, ...blame) === c ? c : published(Math.min(...blame)) });
    if (c === 0) return { outcome: "culprit", publish: 0, blame: [0] };
    if (ask([c]) === "red") {
      const blame = closure(deps, [c]);
      return result(blame.length === 1 ? "culprit" : "interaction", blame);
    }
    let cur = range(c), n = 2;
    const weight = set => closure(deps, [...set, c]).length;
    const test = set => ask([...set, c]) === "red";
    while (cur.length > 1) {
      const chunks = Array.from({ length: n }, (_, i) => cur.slice(Math.floor(i * cur.length / n), Math.floor((i + 1) * cur.length / n)));
      const smaller = chunks.find(ch => weight(ch) < weight(cur) && test(ch));
      if (smaller) { cur = smaller; n = 2; continue; }
      const dropped = n > 2 && chunks.map(ch => cur.filter(i => !ch.includes(i))).find(co => weight(co) < weight(cur) && test(co));
      if (dropped) { cur = dropped; n = Math.max(n - 1, 2); continue; }
      if (n >= cur.length) break;
      n = Math.min(cur.length, 2 * n);
    }
    return result("interaction", closure(deps, [...cur, c]));
  } catch (error) {
    if (!(error instanceof Need)) throw error;
    return error.over ? unresolved("budget") : { probe: error.probe };
  }
}
