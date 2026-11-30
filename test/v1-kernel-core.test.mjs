import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  compareHlc,
  createHlc,
  formatHlc,
  parseHlc,
  probeCowSupport,
  readIncrementalJsonl,
  receiveHlc,
  runInCowOverlay,
  tickHlc,
} from "../scripts/v1/hlc-ledger.mjs";
import {
  compareLex,
  computeVectorPotential,
  createBelief,
  decideVectorRound,
  diagnoseBelief,
  entropyBits,
  selectNextProbe,
  updateBelief,
} from "../scripts/v1/bayesian-integrator.mjs";
import {
  classifyLanguageV1,
  createAntigenStore,
  createHomeostasisState,
  queryImmuneBoost,
  recordAntigen,
  stepHomeostasis,
} from "../scripts/v1/homeostasis-guard.mjs";

describe("v1 DR-01: HLC, O(delta) cursor, and Linux OverlayFS CoW", () => {
  it("preserves HLC monotonicity, causality merge, and lexicographic format", () => {
    const a0 = createHlc("hook", () => 1_700_000_000_000);
    const a1 = tickHlc(a0, 1_700_000_000_000);
    const a2 = tickHlc(a1, 1_699_999_999_000); // backward wall-clock jump
    assert.equal(compareHlc(a0, a1), -1);
    assert.equal(compareHlc(a1, a2), -1);
    assert.equal(a2.pt, a1.pt);
    assert.equal(a2.lc, a1.lc + 1);

    const b0 = createHlc("mcp", () => 1_700_000_000_500);
    const b1 = tickHlc(b0, 1_700_000_000_500);
    const merged = receiveHlc(a2, b1, 1_700_000_000_100);
    assert.equal(compareHlc(b1, merged), -1);
    assert.equal(compareHlc(a2, merged), -1);

    const serialized = [a0, a1, a2, b1, merged].map(formatHlc);
    const sorted = [...serialized].sort();
    assert.deepEqual(serialized, sorted);
    assert.deepEqual(parseHlc(serialized.at(-1)), merged);

    // Reject NaN wallMs and logical counter overflow past 24-bit hex width.
    assert.throws(() => tickHlc(a0, Number.NaN), RangeError);
    assert.throws(() => formatHlc({ pt: 100, lc: 0x1000000, node: "main" }), RangeError);
  });

  it("reads only appended JSONL deltas, defers partial trailing lines, and resets on truncate", () => {
    const dir = mkdtempSync(join(tmpdir(), "hstack-v1-cursor-"));
    try {
      const logPath = join(dir, "events.jsonl");
      writeFileSync(logPath, `${JSON.stringify({ id: 1 })}\n${JSON.stringify({ id: 2 })}\n`);
      const r1 = readIncrementalJsonl(logPath, null);
      assert.equal(r1.records.length, 2);
      assert.equal(r1.cursor.lineCount, 2);

      // Append one complete line and one partial line without newline.
      appendFileSync(logPath, `${JSON.stringify({ id: 3 })}\n{"id":4`);
      const r2 = readIncrementalJsonl(logPath, r1.cursor);
      assert.deepEqual(r2.records, [{ id: 3 }]);
      assert.equal(r2.reset, false);

      // Finish the partial line.
      appendFileSync(logPath, "}\n");
      const r3 = readIncrementalJsonl(logPath, r2.cursor);
      assert.deepEqual(r3.records, [{ id: 4 }]);
      assert.equal(r3.cursor.lineCount, 4);

      // Truncate file -> cursor must reset cleanly.
      writeFileSync(logPath, `${JSON.stringify({ id: 99 })}\n`);
      const r4 = readIncrementalJsonl(logPath, r3.cursor);
      assert.equal(r4.reset, true);
      assert.deepEqual(r4.records, [{ id: 99 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates create/modify/delete (whiteout) inside OverlayFS while leaving lowerDir untouched", () => {
    const probe = probeCowSupport();
    if (!probe.supported) return;

    const lower = mkdtempSync(join(tmpdir(), "hstack-v1-lower-"));
    try {
      writeFileSync(join(lower, "keep.txt"), "original\n");
      writeFileSync(join(lower, "remove-me.txt"), "bye\n");

      const res = runInCowOverlay({
        lowerDir: lower,
        command: "echo created > new.txt && echo updated >> keep.txt && rm remove-me.txt && ln -s /tmp/target-a link.txt",
      });

      assert.equal(res.exitCode, 0);
      assert.deepEqual(
        res.delta.modified.map((m) => m.path).sort(),
        ["keep.txt", "link.txt", "new.txt"],
      );
      assert.deepEqual(res.delta.deleted, ["remove-me.txt"]);
      assert.equal(res.delta.changedCount, 4);
      const linkEntryA = res.delta.modified.find((m) => m.path === "link.txt");
      assert.equal(linkEntryA.target, "/tmp/target-a");

      // Same-length symlink target change must produce a distinct digest.
      const resB = runInCowOverlay({
        lowerDir: lower,
        command: "ln -s /tmp/target-b link.txt",
      });
      const linkEntryB = resB.delta.modified.find((m) => m.path === "link.txt");
      assert.notEqual(linkEntryA.sha256, linkEntryB.sha256);

      // Unsafe overlay option delimiter in lowerDir must be rejected.
      assert.throws(() => runInCowOverlay({ lowerDir: `${lower},ro`, command: "true" }), RangeError);

      // Inner command exiting with 125 must return exitCode 125 instead of throwing mount error, and env must pass through.
      const res125 = runInCowOverlay({
        lowerDir: lower,
        command: 'printf "%s" "$HSTACK_TEST_ENV" && exit 125',
        env: { HSTACK_TEST_ENV: "overlay-env-ok" },
      });
      assert.equal(res125.exitCode, 125);
      assert.equal(res125.stdout, "overlay-env-ok");

      // Lower directory must remain 100% unmodified.
      assert.equal(readFileSync(join(lower, "keep.txt"), "utf8"), "original\n");
      assert.equal(existsSync(join(lower, "remove-me.txt")), true);
      assert.equal(existsSync(join(lower, "new.txt")), false);
    } finally {
      rmSync(lower, { recursive: true, force: true });
    }
  });
});

describe("v1 DR-03: Bayesian noisy group testing & vector Lyapunov convergence", () => {
  it("resolves clean_flake even after a non-monotone false failure (R subset G)", () => {
    let belief = createBelief(6, { alpha: 0.1, beta: 0.005 });
    // Non-monotone observation: [0,1,2] fails once (flaky), then full [0..5] passes!
    belief = updateBelief(belief, [0, 1, 2], "red");
    belief = updateBelief(belief, [0, 1, 2, 3, 4, 5], "green");
    belief = updateBelief(belief, [0, 1, 2], "green");
    belief = updateBelief(belief, [0, 1, 2, 3, 4, 5], "green");

    const diag = diagnoseBelief(belief, { confidenceThreshold: 0.9 });
    assert.equal(diag.status, "resolved");
    assert.equal(diag.kind, "clean_flake");
    assert.deepEqual(diag.blamed, []);

    // Reject out-of-range priors and negative candidate counts.
    assert.throws(() => createBelief(-1), RangeError);
    assert.throws(() => createBelief(4, { alpha: 1.5 }), RangeError);
    assert.throws(
      () => createBelief(4, { priorClean: 0, priorSingle: 0, priorPair: 0, priorMulti: 0 }),
      RangeError,
    );
  });

  it("identifies a single culprit and a pairwise interaction via EIG probes", () => {
    // 1. Single culprit at index 5 in n=8
    let bSingle = createBelief(8, { alpha: 0.05, beta: 0.005 });
    bSingle = updateBelief(bSingle, [0, 1, 2, 3, 4, 5, 6, 7], "red");
    for (let step = 0; step < 12; step += 1) {
      const diag = diagnoseBelief(bSingle, { confidenceThreshold: 0.92 });
      if (diag.status === "resolved") break;
      const { subset, eig } = selectNextProbe(bSingle);
      assert.ok(eig >= 0);
      const outcome = subset.includes(5) ? "red" : "green";
      bSingle = updateBelief(bSingle, subset, outcome);
    }
    const diagSingle = diagnoseBelief(bSingle, { confidenceThreshold: 0.92 });
    assert.equal(diagSingle.kind, "single");
    assert.deepEqual(diagSingle.blamed, [5]);
    assert.ok(entropyBits(bSingle) < 0.6);

    // 2. Pairwise interaction {2, 6} in n=8
    let bPair = createBelief(8, { alpha: 0.05, beta: 0.005 });
    bPair = updateBelief(bPair, [0, 1, 2, 3, 4, 5, 6, 7], "red");
    for (let step = 0; step < 14; step += 1) {
      const diag = diagnoseBelief(bPair, { confidenceThreshold: 0.9 });
      if (diag.status === "resolved") break;
      const { subset } = selectNextProbe(bPair);
      const outcome = subset.includes(2) && subset.includes(6) ? "red" : "green";
      bPair = updateBelief(bPair, subset, outcome);
    }
    const diagPair = diagnoseBelief(bPair, { confidenceThreshold: 0.9 });
    assert.equal(diagPair.kind, "interaction");
    assert.deepEqual(diagPair.blamed, [2, 6]);
  });

  it("permits lexicographic progress (2->2 unaccepted with fewer assertions), catches limit cycles, and triggers co_design_merge", () => {
    const r0 = {
      runStatus: "held",
      unaccepted: 2,
      failingAssertions: 12,
      conflictEdges: 1,
      errorClasses: 3,
      astDiffDigest: "d0",
      errorSignatures: ["E1", "E2"],
      repairable: ["u1", "u2"],
    };
    const r1 = {
      runStatus: "held",
      unaccepted: 2,
      failingAssertions: 4,
      conflictEdges: 1,
      errorClasses: 2,
      astDiffDigest: "d1",
      errorSignatures: ["E1"],
      repairable: ["u1", "u2"],
    };
    assert.equal(compareLex(computeVectorPotential(r1), computeVectorPotential(r0)), -1);
    const d1 = decideVectorRound([r0, r1]);
    assert.equal(d1.decision, "repair");

    // Limit cycle: r2 returns to exact phase signature of r0
    const r2 = { ...r0, failingAssertions: 3 };
    const d2 = decideVectorRound([r0, r1, r2]);
    assert.equal(d2.decision, "stop");
    assert.equal(d2.reason, "limit_cycle");
    assert.equal(d2.matchedRound, 0);

    // Pairwise interaction triggers co_design_merge instead of ping-pong repair
    const rInt = {
      runStatus: "held",
      unaccepted: 2,
      failingAssertions: 2,
      conflictEdges: 1,
      errorClasses: 1,
      interactionPairs: [["u1", "u2"]],
      mergeDepth: 0,
      repairable: ["u1", "u2"],
    };
    const dInt = decideVectorRound([rInt]);
    assert.equal(dInt.decision, "co_design_merge");
    assert.deepEqual(dInt.pairs, [["u1", "u2"]]);
  });
});

describe("v1 DR-05: Unicode Script multilingual guard, CSD homeostasis, and antigen memory", () => {
  it("catches non-Latin scripts and accented European prose while keeping Korean tech code-switching", () => {
    assert.equal(classifyLanguageV1("この関数は入力を検証して結果を返します。").verdict, "drifted");
    assert.equal(classifyLanguageV1("这个函数验证输入并返回计算结果。").verdict, "drifted");
    assert.equal(classifyLanguageV1("Эта функция проверяет входные данные и возвращает результат.").verdict, "drifted");
    assert.equal(classifyLanguageV1("تقوم هذه الدالة بالتحقق من المدخلات وإرجاع النتيجة.").verdict, "drifted");
    assert.equal(classifyLanguageV1("Nous devons vérifier résumé et naïve configuration pour éviter l'erreur.").verdict, "drifted");

    // Normal Korean technical explanation with identifiers and inline code must pass.
    const koreanTech =
      "React Server Components에서 `useEffect`와 `scripts/v1/hlc-ledger.mjs`의 `readIncrementalJsonl`을 조합해 증분 커서를 구현했습니다.";
    assert.equal(classifyLanguageV1(koreanTech).verdict, "korean");
  });

  it("raises early_warning_csd strictly before distill_required on gradual decay", () => {
    let st = createHomeostasisState();
    const trace = [
      { langPurity: 0.96, errorEntropy: 0.05, editCycleIndex: 0.0, contextPressure: 0.1, verifyProgress: 0.95 },
      { langPurity: 0.9, errorEntropy: 0.1, editCycleIndex: 0.05, contextPressure: 0.25, verifyProgress: 0.85 },
      { langPurity: 0.8, errorEntropy: 0.2, editCycleIndex: 0.15, contextPressure: 0.4, verifyProgress: 0.7 },
      { langPurity: 0.68, errorEntropy: 0.3, editCycleIndex: 0.25, contextPressure: 0.55, verifyProgress: 0.55 },
      { langPurity: 0.6, errorEntropy: 0.42, editCycleIndex: 0.35, contextPressure: 0.65, verifyProgress: 0.4 },
      { langPurity: 0.45, errorEntropy: 0.65, editCycleIndex: 0.55, contextPressure: 0.8, verifyProgress: 0.2 },
      { langPurity: 0.3, errorEntropy: 0.85, editCycleIndex: 0.8, contextPressure: 0.9, verifyProgress: 0.05 },
    ];
    const statuses = [];
    for (const obs of trace) {
      const res = stepHomeostasis(st, obs);
      statuses.push(res.status);
      st = res.state;
    }
    const earlyIdx = statuses.indexOf("early_warning_csd");
    const distillIdx = statuses.indexOf("distill_required");
    assert.ok(earlyIdx >= 0, `expected early_warning_csd in ${JSON.stringify(statuses)}`);
    assert.ok(distillIdx > earlyIdx, `expected distill_required after early_warning_csd in ${JSON.stringify(statuses)}`);
  });

  it("amplifies secondary immune boost on repeated antigens and decays exponentially", () => {
    const store = createAntigenStore();
    const t0 = 1_700_000_000_000;
    recordAntigen(store, { signature: "remove_timing_safe_equal", path: "src/auth.mjs", severity: 1.0, nowMs: t0 });
    const q1 = queryImmuneBoost(store, { signature: "remove_timing_safe_equal", path: "src/auth.mjs", nowMs: t0 });
    assert.equal(q1.boost, 1);

    recordAntigen(store, { signature: "remove_timing_safe_equal", path: "src/auth.mjs", severity: 1.0, nowMs: t0 });
    const q2 = queryImmuneBoost(store, { signature: "remove_timing_safe_equal", path: "src/auth.mjs", nowMs: t0 });
    assert.ok(q2.boost > q1.boost * 2);
    assert.equal(q2.escalate, true);

    // After 2 half-lives (14 days), boost drops to 25%
    const tLater = t0 + 14 * 24 * 60 * 60 * 1000;
    const qDecayed = queryImmuneBoost(store, { signature: "remove_timing_safe_equal", path: "src/auth.mjs", nowMs: tLater });
    assert.ok(Math.abs(qDecayed.boost - q2.boost * 0.25) < 1e-4);
  });
});
