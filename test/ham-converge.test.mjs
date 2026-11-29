import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRound, failureFingerprint, isStuck, summarizeRound } from '../scripts/ham/converge.mjs';

const unit = (logicalId, extra = {}) => ({ logicalId, heldReason: 'ERR_GATE_FAILED',
  exitCode: 1, signal: null, timedOut: false, conflictPaths: [], ...extra });
const round = (v, repairable = [unit('a')]) => ({ runStatus: 'held', v, repairable, terminal: [] });
const stop = reason => ({ decision: 'stop', reason });

test('F4: unchanged V stops before checking for stuck units', () => {
  assert.deepEqual(decideRound([round(3), round(3)]), stop('not_decreasing'));
});

test('F5: different stdout digests do not buy another repair', () => {
  const before = unit('a', { stdoutDigest: '1'.repeat(64) });
  const after = unit('a', { stdoutDigest: '2'.repeat(64) });
  const previous = round(3, [before]);
  const rounds = [previous, round(2, [after, unit('b')])];
  assert.equal(isStuck(after, rounds), true);
  assert.deepEqual(decideRound(rounds), { decision: 'repair', units: ['b'] });
  assert.deepEqual(decideRound([previous, round(2, [after])]), stop('stuck'));
  assert.equal(isStuck(after, [previous, round(2, [unit('b')]), round(1, [after])]), false);
});

test('F5: measurements and the conflict path set distinguish failure fingerprints', () => {
  const n = unit('a', { conflictPaths: ['b', 'a', 'b'] });
  const key = failureFingerprint(n);
  assert.equal(failureFingerprint({ ...n, conflictPaths: ['a', 'b'] }), key);
  for (const change of [{ heldReason: 'logic_terminal' }, { exitCode: 2 }, { signal: 'SIGTERM' },
    { timedOut: true }, { timedOut: null }, { conflictPaths: ['a'] }]) {
    assert.notEqual(failureFingerprint({ ...n, ...change }), key);
  }
});

test('F6: a live integration hold stops even when the round limit is reached', () => {
  const r = summarizeRound({ status: 'held', nodes: {
    a: { id: 'a', logicalId: 'a', required: false, status: 'held_integration' },
  } });
  assert.deepEqual(decideRound([r], { maxRounds: 0 }), stop('terminal_state'));
});

test('F26: a held run with no repair targets cannot land', () => {
  assert.deepEqual(decideRound([round(0, [])]), stop('stuck'));
  assert.deepEqual(decideRound([{ ...round(0, []), runStatus: 'completed' }], { maxRounds: 0 }), { decision: 'land' });
});

test('F27: the fourth round stops even though V strictly decreases', () => {
  const rounds = [];
  for (const v of [4, 3, 2, 1]) {
    const id = `unit-${v}`;
    rounds.push(round(v, [unit(id)]));
    assert.deepEqual(decideRound(rounds), v === 1 ? stop('max_rounds') : { decision: 'repair', units: [id] });
  }
});

test('summarizeRound counts required live upstream holds and applies the repair depth limit', () => {
  const nodes = [
    { id: 'a', logicalId: 'a', status: 'superseded_by_repair' },
    { id: 'a::repair::e1', logicalId: 'a', repairDepth: 1, status: 'held_conflict',
      heldReason: 'ERR_MERGE_CONFLICT', conflict: { paths: ['b', 'a', 'b'] } },
    { id: 'b::repair::e2', logicalId: 'b', repairDepth: 2, status: 'failed_logic' },
    { id: 'c', logicalId: 'c', status: 'held_upstream', dependsOn: ['a::repair::e1'] },
    { id: 'd', logicalId: 'd', status: 'failed_logic', required: false, attempt: { failureClass: 'logic_terminal' } },
    { id: 'e', logicalId: 'e', status: 'accepted' },
  ];
  const r = summarizeRound({ status: 'held', nodes: Object.fromEntries(nodes.map(n => [n.id, n])) });
  assert.equal(r.runStatus, 'held');
  assert.equal(r.v, 3);
  assert.deepEqual(r.terminal, []);
  assert.deepEqual(r.repairable, [unit('a', { heldReason: 'ERR_MERGE_CONFLICT', exitCode: null,
    timedOut: null, conflictPaths: ['a', 'b'] }), unit('d', { heldReason: 'logic_terminal', exitCode: null, timedOut: null })]);
});
