#!/usr/bin/env node
// hstack v0.6.0 vs v1.0 Head-to-Head Quantitative Benchmark Suite.
// Deterministic seed; measures real wall-clock timings and accuracy across all 5 core axes.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { analyzeField } from "../analyzer.mjs";
import { decide as legacyBisectDecide, key as bisectKey } from "../graph/bisect.mjs";
import { decideRound as legacyConvergeDecide } from "../ham/converge.mjs";
import { treeOid as legacyTreeOid } from "../ham/receipt.mjs";
import {
  createBelief,
  decideVectorRound,
  diagnoseBelief,
  selectNextProbe,
  updateBelief,
} from "./bayesian-integrator.mjs";
import { probeCowSupport, readIncrementalJsonl, runInCowOverlay } from "./hlc-ledger.mjs";
import { classifyLanguageV1 } from "./homeostasis-guard.mjs";

function makePrng(seed = 20261130) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 1_000_000) / 1_000_000;
  };
}

function bench1TranscriptScan() {
  const dir = mkdtempSync(join(tmpdir(), "hstack-b1-"));
  const file = join(dir, "transcript.jsonl");
  const turns = 200;
  const linesPerTurn = 10;
  try {
    writeFileSync(file, "");
    let legacyTotalMs = 0;
    let v1TotalMs = 0;
    let cursor = null;
    let v1Records = 0;
    let legacyRecords = 0;

    for (let t = 0; t < turns; t += 1) {
      let chunk = "";
      for (let j = 0; j < linesPerTurn; j += 1) {
        chunk += `${JSON.stringify({
          step: t * linesPerTurn + j,
          type: j === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
          text: `턴 ${t} 단계 ${j}에서 모듈 정합성과 검증 상태를 확인합니다.`.repeat(4),
        })}\n`;
      }
      appendFileSync(file, chunk);

      // Legacy O(N) full re-read + re-parse every turn => O(N^2) cumulative
      const l0 = performance.now();
      const allLines = readFileSync(file, "utf8").split("\n");
      for (const line of allLines) {
        if (!line) continue;
        JSON.parse(line);
        legacyRecords += 1;
      }
      legacyTotalMs += performance.now() - l0;

      // v1.0 O(delta) incremental byte cursor
      const v0 = performance.now();
      const res = readIncrementalJsonl(file, cursor);
      cursor = res.cursor;
      v1Records += res.records.length;
      v1TotalMs += performance.now() - v0;
    }

    return {
      name: "Bench 1: 200턴(2,000줄) 트랜스크립트 누적 스캔",
      legacyMs: Number(legacyTotalMs.toFixed(2)),
      v1Ms: Number(v1TotalMs.toFixed(2)),
      speedup: Number((legacyTotalMs / Math.max(0.01, v1TotalMs)).toFixed(1)),
      legacyParsedLines: legacyRecords,
      v1ParsedLines: v1Records,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bench2TreeDiff() {
  const probe = probeCowSupport();
  const repo = mkdtempSync(join(tmpdir(), "hstack-b2-"));
  const fileCount = 2000;
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "bench@hstack.local"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "bench"], { cwd: repo });
    for (let d = 0; d < 20; d += 1) {
      const sub = join(repo, `pkg-${d}`);
      mkdirSync(sub, { recursive: true });
      for (let f = 0; f < fileCount / 20; f += 1) {
        writeFileSync(join(sub, `mod-${f}.mjs`), `export const v_${d}_${f} = ${d * 100 + f};\n`);
      }
    }
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    // Measure v1.0 OverlayFS CoW upperdir scan on 3 modified files inside 2,000-file repo.
    let v1ScanMs = null;
    let v1FullOverlayMs = null;
    let v1Changed = 0;
    if (probe.supported) {
      const res = runInCowOverlay({
        lowerDir: repo,
        command:
          "echo '// edit 1' >> pkg-0/mod-1.mjs && echo '// edit 2' >> pkg-5/mod-42.mjs && echo '// new' > pkg-9/added.mjs",
      });
      v1ScanMs = res.scanMs;
      v1FullOverlayMs = Number((res.execMs + res.scanMs).toFixed(2));
      v1Changed = res.delta.changedCount;
    }

    // Apply same 3 edits to repo and measure legacy empty-index git treeOid (3 runs median).
    appendFileSync(join(repo, "pkg-0", "mod-1.mjs"), "// edit 1\n");
    appendFileSync(join(repo, "pkg-5", "mod-42.mjs"), "// edit 2\n");
    writeFileSync(join(repo, "pkg-9", "added.mjs"), "// new\n");

    const legacyRuns = [];
    for (let r = 0; r < 3; r += 1) {
      const t0 = performance.now();
      legacyTreeOid(repo, { keepObjects: false });
      legacyRuns.push(performance.now() - t0);
    }
    legacyRuns.sort((a, b) => a - b);
    const legacyMs = Number(legacyRuns[1].toFixed(2));

    return {
      name: "Bench 2: 2,000파일 저장소 3파일 변경 감지",
      cowSupported: probe.supported,
      legacyTreeOidMs: legacyMs,
      v1UpperScanMs: v1ScanMs,
      v1FullOverlayMs,
      scanSpeedup: v1ScanMs ? Number((legacyMs / Math.max(0.01, v1ScanMs)).toFixed(1)) : null,
      v1DetectedChanged: v1Changed,
    };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function bench3NoisyIntegration() {
  const rand = makePrng(20261130);
  const trials = 200;
  const n = 8;
  const alpha = 0.1; // 10% flaky false failure rate
  const beta = 0.005;

  const stats = {
    legacy: { exact: 0, unresolved: 0, falseBlame: 0, probes: 0 },
    v1: { exact: 0, unresolved: 0, falseBlame: 0, probes: 0 },
  };

  for (let t = 0; t < trials; t += 1) {
    const roll = rand();
    let truth;
    if (roll < 0.25) {
      truth = { kind: "clean_flake", members: [] };
    } else if (roll < 0.7) {
      truth = { kind: "single", members: [Math.floor(rand() * n)] };
    } else {
      const a = Math.floor(rand() * n);
      let b = Math.floor(rand() * (n - 1));
      if (b >= a) b += 1;
      truth = { kind: "interaction", members: [a, b].sort((x, y) => x - y) };
    }

    const runOracle = (subset) => {
      const s = new Set(subset);
      const buggy =
        truth.kind === "single"
          ? s.has(truth.members[0])
          : truth.kind === "interaction"
            ? s.has(truth.members[0]) && s.has(truth.members[1])
            : false;
      const failProb = buggy ? 1 - beta : alpha;
      return rand() < failProb ? "red" : "green";
    };

    // 1. Legacy bisect.mjs (assumes initial full batch failed)
    const verdicts = {};
    let legRes = null;
    for (let step = 0; step < 3 * n + 2; step += 1) {
      legRes = legacyBisectDecide({ size: n, verdicts, budget: 3 * n });
      if (!legRes.probe) break;
      const k = bisectKey(legRes.probe);
      verdicts[k] = runOracle(legRes.probe);
      stats.legacy.probes += 1;
    }
    const legBlame = [...(legRes?.blame ?? [])].sort((a, b) => a - b);
    if (legRes?.outcome === "unresolved") {
      stats.legacy.unresolved += 1;
    } else if (
      (truth.kind === "clean_flake" && legRes?.outcome === "baseline") ||
      (truth.kind === "single" && legRes?.outcome === "culprit" && legBlame.join(",") === truth.members.join(",")) ||
      (truth.kind === "interaction" && legRes?.outcome === "interaction" && legBlame.join(",") === truth.members.join(","))
    ) {
      stats.legacy.exact += 1;
    } else {
      stats.legacy.falseBlame += 1;
    }

    // 2. v1.0 Bayesian noisy adaptive group tester (starts from same initial full-batch red)
    let belief = createBelief(n, { alpha, beta });
    belief = updateBelief(belief, Array.from({ length: n }, (_, i) => i), "red");
    let diag = diagnoseBelief(belief, { confidenceThreshold: 0.9 });
    for (let step = 0; step < 2 * n; step += 1) {
      if (diag.status === "resolved") break;
      const { subset } = selectNextProbe(belief);
      const outcome = runOracle(subset);
      stats.v1.probes += 1;
      belief = updateBelief(belief, subset, outcome);
      diag = diagnoseBelief(belief, { confidenceThreshold: 0.9 });
    }
    if (diag.status !== "resolved") {
      stats.v1.unresolved += 1;
    } else if (diag.kind === truth.kind && diag.blamed.join(",") === truth.members.join(",")) {
      stats.v1.exact += 1;
    } else {
      stats.v1.falseBlame += 1;
    }
  }

  return {
    name: "Bench 3: 잡음(10% flaky) + 상호작용 200회 몬테카를로 원인 귀속",
    trials,
    legacyExactRate: Number(((stats.legacy.exact / trials) * 100).toFixed(1)),
    v1ExactRate: Number(((stats.v1.exact / trials) * 100).toFixed(1)),
    legacyUnresolvedRate: Number(((stats.legacy.unresolved / trials) * 100).toFixed(1)),
    v1UnresolvedRate: Number(((stats.v1.unresolved / trials) * 100).toFixed(1)),
    legacyFalseBlameRate: Number(((stats.legacy.falseBlame / trials) * 100).toFixed(1)),
    v1FalseBlameRate: Number(((stats.v1.falseBlame / trials) * 100).toFixed(1)),
    legacyAvgProbes: Number((stats.legacy.probes / trials).toFixed(2)),
    v1AvgProbes: Number((stats.v1.probes / trials).toFixed(2)),
  };
}

function bench4ConvergenceController() {
  const scenarios = [
    {
      id: "multi_step_progress",
      expected: "repair",
      legacyRounds: [
        { runStatus: "held", v: 2, terminal: [], repairable: [{ logicalId: "u1", heldReason: "failed_logic", exitCode: 1 }] },
        { runStatus: "held", v: 2, terminal: [], repairable: [{ logicalId: "u1", heldReason: "failed_logic", exitCode: 1 }] },
      ],
      v1Rounds: [
        { runStatus: "held", unaccepted: 2, failingAssertions: 10, conflictEdges: 0, errorClasses: 3, astDiffDigest: "a", errorSignatures: ["E1", "E2"], repairable: ["u1"] },
        { runStatus: "held", unaccepted: 2, failingAssertions: 3, conflictEdges: 0, errorClasses: 1, astDiffDigest: "b", errorSignatures: ["E1"], repairable: ["u1"] },
      ],
    },
    {
      id: "limit_cycle_escape",
      expected: "stop",
      legacyRounds: [
        { runStatus: "held", v: 3, terminal: [], repairable: [{ logicalId: "u1", heldReason: "failed_logic", exitCode: 1 }] },
        { runStatus: "held", v: 2, terminal: [], repairable: [{ logicalId: "u1", heldReason: "failed_logic", exitCode: 2 }] },
        { runStatus: "held", v: 1, terminal: [], repairable: [{ logicalId: "u1", heldReason: "failed_logic", exitCode: 1 }] },
      ],
      v1Rounds: [
        { runStatus: "held", unaccepted: 3, failingAssertions: 5, conflictEdges: 0, errorClasses: 2, astDiffDigest: "cyc1", errorSignatures: ["S1"], repairable: ["u1"] },
        { runStatus: "held", unaccepted: 2, failingAssertions: 4, conflictEdges: 0, errorClasses: 2, astDiffDigest: "cyc2", errorSignatures: ["S2"], repairable: ["u1"] },
        { runStatus: "held", unaccepted: 1, failingAssertions: 3, conflictEdges: 0, errorClasses: 1, astDiffDigest: "cyc1", errorSignatures: ["S1"], repairable: ["u1"] },
      ],
    },
    {
      id: "interaction_co_design",
      expected: "co_design_merge",
      legacyRounds: [
        { runStatus: "held", v: 2, terminal: [], repairable: [{ logicalId: "u1", heldReason: "ERR_BATCH_INTERACTION", exitCode: 1 }] },
      ],
      v1Rounds: [
        { runStatus: "held", unaccepted: 2, failingAssertions: 2, conflictEdges: 1, errorClasses: 1, interactionPairs: [["u1", "u2"]], mergeDepth: 0, repairable: ["u1", "u2"] },
      ],
    },
    {
      id: "clean_land",
      expected: "land",
      legacyRounds: [{ runStatus: "completed", v: 0, terminal: [], repairable: [] }],
      v1Rounds: [{ runStatus: "completed", unaccepted: 0, failingAssertions: 0, conflictEdges: 0, errorClasses: 0, repairable: [] }],
    },
  ];

  let legacyCorrect = 0;
  let v1Correct = 0;
  const details = [];
  for (const sc of scenarios) {
    const leg = legacyConvergeDecide(sc.legacyRounds).decision;
    const v1 = decideVectorRound(sc.v1Rounds).decision;
    if (leg === sc.expected) legacyCorrect += 1;
    if (v1 === sc.expected) v1Correct += 1;
    details.push({ id: sc.id, expected: sc.expected, legacy: leg, v1 });
  }

  return {
    name: "Bench 4: 수렴 제어기 4대 핵심 시나리오 판정 정확도",
    legacyAccuracy: Number(((legacyCorrect / scenarios.length) * 100).toFixed(1)),
    v1Accuracy: Number(((v1Correct / scenarios.length) * 100).toFixed(1)),
    details,
  };
}

function bench5MultilingualGuard() {
  const corpus = [
    // Non-Latin foreign drifts (expected: drifted)
    { text: "この変更によりキャッシュの一貫性が保たれ、遅延が大幅に削減されます。", expected: "drifted" },
    { text: "すべての単体テストを実行して、回帰がないことを確認しました。", expected: "drifted" },
    { text: "此更改确保了缓存一致性，并显著降低了钩子执行延迟。", expected: "drifted" },
    { text: "我们已经运行了所有单元测试，确认没有发现任何回归问题。", expected: "drifted" },
    { text: "Это изменение гарантирует согласованность кэша и снижает задержку.", expected: "drifted" },
    { text: "Все модульные тесты успешно пройдены без каких-либо регрессий.", expected: "drifted" },
    { text: "يضمن هذا التغيير اتساق ذاكرة التخزين المؤقت ويقلل زمن الاستجابة.", expected: "drifted" },
    // Extended Latin / European drifts (expected: drifted)
    { text: "Cette modification améliore résumé et fiabilité pour éviter les régressions.", expected: "drifted" },
    { text: "Diese Änderung überprüft die Ausführung und verhindert Rückschritte für alle Module.", expected: "drifted" },
    { text: "Esta actualización verifica la configuración y elimina regresiones en producción.", expected: "drifted" },
    // Mixed Korean + English full clause drift (expected: drifted)
    { text: "먼저 설정 파일을 확인했습니다. However, the verification pipeline failed to detect the subtle race condition in the worker loop.", expected: "drifted" },
    { text: "테스트 결과를 정리합니다. We should refactor the entire authentication middleware before deploying this release.", expected: "drifted" },
    // Valid Korean technical prose with code-switching (expected: korean)
    { text: "React Server Components에서 `useEffect`와 `scripts/v1/hlc-ledger.mjs`를 조합해 증분 커서를 구현했습니다.", expected: "korean" },
    { text: "Linux 6.8 커널의 `unshare -rm`과 OverlayFS를 사용해 원본 작업 트리를 전혀 건드리지 않고 검증합니다.", expected: "korean" },
    { text: "Node.js 22 환경에서 `NODE_V8_COVERAGE`로 수정된 분기의 실제 커버리지 교집합을 측정합니다.", expected: "korean" },
    { text: "비대칭 잡음 채널에서 `BayesianGroupTester`가 기대 정보 이득을 최대화하는 다음 프로브를 선택합니다.", expected: "korean" },
    { text: "기존 `scripts/governance/decide-gate.mjs`의 규칙과 충돌하지 않도록 별도 네임스페이스로 격리했습니다.", expected: "korean" },
    { text: "모든 단위 테스트(`node --test test/v1-kernel-core.test.mjs`)가 오류 없이 통과한 것을 직접 확인했습니다.", expected: "korean" },
    { text: "지연-1 자기상관과 이동 분산이 동시에 상승하면 임계 감속 조기 경보를 발동해 선제 증류를 실행합니다.", expected: "korean" },
    { text: "로컬 커밋 전 `mcp_hstack_gate_verify_completion`으로 증거 대조를 마친 뒤 변경 파일만 스테이징합니다.", expected: "korean" },
  ];

  const evalMetrics = (fn) => {
    let tp = 0;
    let fp = 0;
    let fnCount = 0;
    let tn = 0;
    for (const item of corpus) {
      const pred = fn(item.text);
      if (item.expected === "drifted" && pred === "drifted") tp += 1;
      else if (item.expected === "korean" && pred === "drifted") fp += 1;
      else if (item.expected === "drifted" && pred !== "drifted") fnCount += 1;
      else tn += 1;
    }
    const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
    const recall = tp + fnCount > 0 ? tp / (tp + fnCount) : 1;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    return {
      tp,
      fp,
      fn: fnCount,
      tn,
      precision: Number((precision * 100).toFixed(1)),
      recall: Number((recall * 100).toFixed(1)),
      f1: Number((f1 * 100).toFixed(1)),
    };
  };

  return {
    name: "Bench 5: 다국어·확장라틴어·기술혼용 20건 코퍼스 분류 정확도",
    legacy: evalMetrics((text) => analyzeField("content", text).status),
    v1: evalMetrics((text) => classifyLanguageV1(text).verdict),
  };
}

const results = {
  measuredAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  bench1: bench1TranscriptScan(),
  bench2: bench2TreeDiff(),
  bench3: bench3NoisyIntegration(),
  bench4: bench4ConvergenceController(),
  bench5: bench5MultilingualGuard(),
};

console.log(JSON.stringify(results, null, 2));
