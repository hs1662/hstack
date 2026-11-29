const repairableStates = new Set(['failed_logic', 'held_conflict']);
const terminalStates = new Set(['held_integration', 'held_blocked', 'held_infra', 'held_flaky']);
const pathSet = paths => [...new Set(paths ?? [])].sort();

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
  if (k >= limits.maxRounds) return { decision: 'stop', reason: 'max_rounds' };
  if (k >= 1 && cur.v >= rounds[k - 1].v) return { decision: 'stop', reason: 'not_decreasing' };
  const targets = cur.repairable.filter(n => !isStuck(n, rounds));
  if (targets.length === 0) return { decision: 'stop', reason: 'stuck' };
  return { decision: 'repair', units: targets.map(n => n.logicalId) };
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
