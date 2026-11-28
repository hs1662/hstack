// Pure batch bisection (SSOT 4.7): which sets still need a gate run, and who is to blame. No I/O, no git.
// A set is a sorted index array; its key is set.join(","), "" being the baseline. The decision is re-derived from the
// recorded verdicts on every call, so a crash between two probes loses nothing.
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

export function decide({ size, deps = {}, verdicts, budget = 3 * size }) {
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
