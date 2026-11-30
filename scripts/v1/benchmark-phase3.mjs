#!/usr/bin/env node
// hstack v1.0 Phase 3 Quantitative Benchmark Suite (DR-01 CoW+Landlock Runtime + DR-03 Bayesian Integrator & Vector Lyapunov).
// Measures real wall-clock timings, kernel Landlock enforcement, 2,000/10,000-file CoW scaling,
// 10% noise Bayesian integration accuracy through real bisect.mjs, speculative partial-order throughput,
// and vector Lyapunov + co_design_merge finite termination.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { decide as engineBisectDecide, key as bisectKey } from "../graph/bisect.mjs";
import { decideRound as engineConvergeDecide } from "../ham/converge.mjs";
import { planPartialOrderWaves } from "./bayesian-integrator.mjs";
import { probeIsolationCapabilities, runInCowSandbox } from "./cow-sandbox.mjs";

function makePrng(seed = 20261130) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 1_000_000) / 1_000_000;
  };
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return Number(s[Math.floor(s.length / 2)].toFixed(3));
}

function buildSyntheticRepo(fileCount, { withSubmodule = false } = {}) {
  const repo = mkdtempSync(join(tmpdir(), `hstack-p3-repo-${fileCount}-`));
  const subDirs = 20;
  const perDir = Math.ceil(fileCount / subDirs);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "bench@hstack.local"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "bench"], { cwd: repo });
  execFileSync("git", ["config", "gc.auto", "0"], { cwd: repo });
  let created = 0;
  for (let d = 0; d < subDirs && created < fileCount; d += 1) {
    const sub = join(repo, `pkg-${d}`);
    mkdirSync(sub, { recursive: true });
    for (let f = 0; f < perDir && created < fileCount; f += 1) {
      writeFileSync(join(sub, `mod-${f}.mjs`), `export const v_${d}_${f} = ${created};\n`);
      created += 1;
    }
  }
  if (withSubmodule) {
    const subRepo = mkdtempSync(join(tmpdir(), "hstack-p3-sub-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: subRepo });
      execFileSync("git", ["config", "user.email", "bench@hstack.local"], { cwd: subRepo });
      execFileSync("git", ["config", "user.name", "bench"], { cwd: subRepo });
      execFileSync("git", ["config", "gc.auto", "0"], { cwd: subRepo });
      writeFileSync(join(subRepo, "sub.txt"), "sub\n");
      execFileSync("git", ["add", "-A"], { cwd: subRepo });
      execFileSync("git", ["-c", "gc.auto=0", "commit", "-q", "-m", "sub"], { cwd: subRepo });
      execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subRepo, "vendor/sub"], { cwd: repo });
    } finally {
      rmSync(subRepo, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "gc.auto=0", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function bench1CowAndLandlock() {
  const caps = probeIsolationCapabilities({ forceRefresh: true });
  const runs2kTotal = [];
  const runs2kScan = [];
  let changed2k = 0;
  let landlockBlockedEacces = false;

  const repo2k = buildSyntheticRepo(2000, { withSubmodule: true });
  try {
    // Warm up dentry/page cache once before timed trials.
    runInCowSandbox({
      lowerDir: repo2k,
      landlock: "off",
      allowFallback: true,
      command: "echo '// warmup' >> pkg-0/mod-0.mjs",
    });
    for (let i = 0; i < 7; i += 1) {
      const r = runInCowSandbox({
        lowerDir: repo2k,
        landlock: "off",
        allowFallback: true,
        command: "echo '// e1' >> pkg-0/mod-0.mjs && echo '// e2' >> pkg-5/mod-10.mjs && rm pkg-1/mod-1.mjs && echo '// n' > pkg-9/new.mjs",
      });
      runs2kTotal.push(r.totalMs);
      runs2kScan.push(r.scanMs);
      changed2k = r.delta.changedCount;
    }

    // Verify kernel Landlock blocks absolute path write into lowerDir (EACCES).
    const victim = join(repo2k, "pkg-0", "mod-0.mjs");
    const victimBefore = readFileSync(victim, "utf8");
    const landlockRun = runInCowSandbox({
      lowerDir: repo2k,
      landlock: caps.landlock ? "require" : "off",
      allowFallback: true,
      argv: [
        process.execPath,
        "-e",
        `const fs=require("node:fs"); let c="NONE"; try { fs.writeFileSync(${JSON.stringify(victim)}, "hacked"); } catch(e) { c=e.code; } console.log(c);`,
      ],
    });
    landlockBlockedEacces =
      caps.landlock &&
      landlockRun.landlockEnforced &&
      landlockRun.stdout.trim() === "EACCES" &&
      readFileSync(victim, "utf8") === victimBefore;
  } finally {
    rmSync(repo2k, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  const runs10kScan = [];
  const runs10kTotal = [];
  const repo10k = buildSyntheticRepo(10000);
  try {
    runInCowSandbox({
      lowerDir: repo10k,
      landlock: "off",
      allowFallback: true,
      command: "echo '// warmup' >> pkg-0/mod-0.mjs",
    });
    for (let i = 0; i < 5; i += 1) {
      const r = runInCowSandbox({
        lowerDir: repo10k,
        landlock: "off",
        allowFallback: true,
        command: "echo '// e1' >> pkg-0/mod-0.mjs && echo '// e2' >> pkg-10/mod-10.mjs && rm pkg-2/mod-2.mjs",
      });
      runs10kScan.push(r.scanMs);
      runs10kTotal.push(r.totalMs);
    }
  } finally {
    rmSync(repo10k, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  const median2kTotalMs = median(runs2kTotal);
  const median2kScanMs = median(runs2kScan);
  const median10kScanMs = median(runs10kScan);

  return {
    name: "Bench 1 (DR-01): 2,000/10,000파일 + 서브모듈 CoW 격리·차분 및 Landlock 차단",
    recommendedEngine: caps.recommendedEngine,
    landlockAbi: caps.landlockAbi,
    landlockBlockedEacces,
    repo2kChangedDetected: changed2k,
    repo2kMedianTotalMs: median2kTotalMs,
    repo2kMedianUpperScanMs: median2kScanMs,
    repo10kMedianTotalMs: median(runs10kTotal),
    repo10kMedianUpperScanMs: median10kScanMs,
    gate2kTotalUnder50Ms: median2kTotalMs < 50,
    gate2kScanUnder15Ms: median2kScanMs <= 15,
    gate10kScanUnder15Ms: median10kScanMs <= 15,
    pass: median2kTotalMs < 50 && median10kScanMs <= 15 && (!caps.landlock || landlockBlockedEacces),
  };
}

function bench2BayesianEngineIntegration() {
  const rand = makePrng(20261130);
  const trials = 200;
  const n = 8;
  const alpha = 0.1;
  const beta = 0.005;

  const stats = {
    deterministic: { exact: 0, unresolved: 0, falseBlame: 0, probes: 0 },
    bayesian: { exact: 0, unresolved: 0, falseBlame: 0, probes: 0 },
  };

  for (let t = 0; t < trials; t += 1) {
    const roll = rand();
    let truth;
    if (roll < 0.25) truth = { kind: "clean_flake", members: [] };
    else if (roll < 0.7) truth = { kind: "single", members: [Math.floor(rand() * n)] };
    else {
      const a = Math.floor(rand() * n);
      let b = Math.floor(rand() * (n - 1));
      if (b >= a) b += 1;
      truth = { kind: "interaction", members: [a, b].sort((x, y) => x - y) };
    }

    const oracle = (subset) => {
      const s = new Set(subset);
      const buggy =
        truth.kind === "single"
          ? s.has(truth.members[0])
          : truth.kind === "interaction"
            ? s.has(truth.members[0]) && s.has(truth.members[1])
            : false;
      return rand() < (buggy ? 1 - beta : alpha) ? "red" : "green";
    };

    // 1. Deterministic mode in bisect.mjs
    const verdicts = {};
    let detRes;
    for (let step = 0; step < 3 * n + 2; step += 1) {
      detRes = engineBisectDecide({ size: n, verdicts, budget: 3 * n, mode: "deterministic" });
      if (!detRes.probe) break;
      verdicts[bisectKey(detRes.probe)] = oracle(detRes.probe);
      stats.deterministic.probes += 1;
    }
    const detBlame = [...(detRes?.blame ?? [])].sort((a, b) => a - b);
    if (detRes?.outcome === "unresolved") stats.deterministic.unresolved += 1;
    else if (
      (truth.kind === "clean_flake" && detRes?.outcome === "baseline") ||
      (truth.kind === "single" && detRes?.outcome === "culprit" && detBlame.join(",") === truth.members.join(",")) ||
      (truth.kind === "interaction" && detRes?.outcome === "interaction" && detBlame.join(",") === truth.members.join(","))
    ) {
      stats.deterministic.exact += 1;
    } else {
      stats.deterministic.falseBlame += 1;
    }

    // 2. Bayesian mode in bisect.mjs
    const records = [];
    let bayRes;
    for (let step = 0; step < 2 * n + 2; step += 1) {
      bayRes = engineBisectDecide({
        size: n,
        records,
        verdicts: {},
        budget: 2 * n,
        mode: "bayesian",
        alpha,
        beta,
        confidenceThreshold: 0.9,
      });
      if (!bayRes.probe) break;
      records.push({ members: bayRes.probe, verdict: oracle(bayRes.probe) });
      stats.bayesian.probes += 1;
    }
    const bayBlame = [...(bayRes?.blame ?? [])].sort((a, b) => a - b);
    if (bayRes?.outcome === "unresolved") stats.bayesian.unresolved += 1;
    else if (
      (truth.kind === "clean_flake" && bayRes?.outcome === "clean_flake") ||
      (truth.kind === "single" && bayRes?.outcome === "culprit" && bayBlame.join(",") === truth.members.join(",")) ||
      (truth.kind === "interaction" && bayRes?.outcome === "interaction" && bayBlame.join(",") === truth.members.join(","))
    ) {
      stats.bayesian.exact += 1;
    } else {
      stats.bayesian.falseBlame += 1;
    }
  }

  const bayExactRate = Number(((stats.bayesian.exact / trials) * 100).toFixed(1));
  return {
    name: "Bench 2 (DR-03): bisect.mjs 실엔진 10% 잡음 200회 몬테카를로 원인 귀속",
    trials,
    deterministicExactRate: Number(((stats.deterministic.exact / trials) * 100).toFixed(1)),
    bayesianExactRate: bayExactRate,
    deterministicUnresolvedRate: Number(((stats.deterministic.unresolved / trials) * 100).toFixed(1)),
    bayesianUnresolvedRate: Number(((stats.bayesian.unresolved / trials) * 100).toFixed(1)),
    deterministicFalseBlameRate: Number(((stats.deterministic.falseBlame / trials) * 100).toFixed(1)),
    bayesianFalseBlameRate: Number(((stats.bayesian.falseBlame / trials) * 100).toFixed(1)),
    deterministicAvgProbes: Number((stats.deterministic.probes / trials).toFixed(2)),
    bayesianAvgProbes: Number((stats.bayesian.probes / trials).toFixed(2)),
    gateAccuracyAtLeast90Pct: bayExactRate >= 90,
    pass: bayExactRate >= 90,
  };
}

function bench3PartialOrderThroughput() {
  // 12 orthogonal write nodes across 3 distinct gate policies (4 per gate).
  const nodes = [];
  for (let g = 0; g < 3; g += 1) {
    for (let i = 0; i < 4; i += 1) {
      nodes.push({
        id: `mod-g${g}-${i}`,
        writeScope: [`pkg-${g}/file-${i}.mjs`],
        readScope: [],
        dependsOn: [],
        gateKey: `gate-${g}`,
      });
    }
  }
  const plan = planPartialOrderWaves(nodes);
  return {
    name: "Bench 3 (DR-03): 이종 게이트 12노드 투기적 부분순서 통합 격자",
    totalNodes: plan.totalNodes,
    totalWaves: plan.totalWaves,
    parallelLanesInWave0: plan.waves[0]?.lanes.length ?? 0,
    legacySerialSteps: plan.legacySerialSteps,
    speculativeGateRuns: plan.speculativeGateRuns,
    gateReductionPct: plan.theoreticalGateReductionPct,
    pass: plan.totalWaves === 1 && plan.speculativeGateRuns === 3 && plan.theoreticalGateReductionPct >= 75,
  };
}

function bench4VectorConverge() {
  const unit = (id, exitCode = 1) => ({
    logicalId: id,
    heldReason: "ERR_GATE_FAILED",
    exitCode,
    signal: null,
    timedOut: false,
    conflictPaths: [],
  });
  const cases = [
    {
      id: "lex_assertion_drop",
      expected: "repair",
      got: engineConvergeDecide([
        { runStatus: "held", v: 2, failingAssertions: 10, repairable: [unit("a", 1)], terminal: [] },
        { runStatus: "held", v: 2, failingAssertions: 3, repairable: [unit("a", 2)], terminal: [] },
      ]).decision,
    },
    {
      id: "interaction_co_design_merge",
      expected: "co_design_merge",
      got: engineConvergeDecide([
        { runStatus: "held", v: 2, interactionPairs: [["a", "b"]], mergeDepth: 0, repairable: [unit("a"), unit("b")], terminal: [] },
      ]).decision,
    },
    {
      id: "limit_cycle_stop",
      expected: "stop:limit_cycle",
      got: (() => {
        const r = engineConvergeDecide([
          { runStatus: "held", v: 2, failingAssertions: 5, astDiffDigest: "d1", errorSignatures: ["E1"], repairable: [unit("a", 1)], terminal: [] },
          { runStatus: "held", v: 2, failingAssertions: 3, astDiffDigest: "d2", errorSignatures: ["E2"], repairable: [unit("a", 2)], terminal: [] },
          { runStatus: "held", v: 1, failingAssertions: 1, astDiffDigest: "d1", errorSignatures: ["E1"], repairable: [unit("a", 3)], terminal: [] },
        ]);
        return `${r.decision}:${r.reason}`;
      })(),
    },
    {
      id: "completed_land",
      expected: "land",
      got: engineConvergeDecide([{ runStatus: "completed", v: 0, repairable: [], terminal: [] }]).decision,
    },
  ];
  const passed = cases.filter((c) => c.got === c.expected).length;
  return {
    name: "Bench 4 (DR-03): converge.mjs 본체 벡터 리아푸노프·합병 재작성 4대 시나리오",
    passed,
    total: cases.length,
    accuracyPct: Number(((passed / cases.length) * 100).toFixed(1)),
    pass: passed === cases.length,
  };
}

const results = [
  bench1CowAndLandlock(),
  bench2BayesianEngineIntegration(),
  bench3PartialOrderThroughput(),
  bench4VectorConverge(),
];

const allPass = results.every((r) => r.pass);
console.log(JSON.stringify({ phase: "Phase 3 (DR-01 + DR-03)", allPass, results }, null, 2));
if (!allPass) process.exit(1);
