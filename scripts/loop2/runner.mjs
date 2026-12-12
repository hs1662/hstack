// loop2 실행기: Tree-Hash Seal 기반 즉시 수렴(무변경 워커 0회), Shadow Worktree 격리 실행, CLI(dry-run|status|seal|rules|run)
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDataDir, ensureDir, hasUnsafePathSymlink, isSymlink, runSubprocessAsync, writeJsonAtomic } from "../core/io.mjs";
import { probeNativeQuotaAsync } from "../governance/native-harness.mjs";
import { buildH0Prompt, loadTreeSeal, selectNextScope, writeTreeSeal } from "./scope.mjs";
import { evaluateCodeCandidate, runDeclarativeRules } from "./evaluator.mjs";

const ORPHAN_WT_RE = /^(?:wt|rg|audit|obj)-/;

async function gitAsync(cwd, args, timeout = 30_000) {
  const r = await runSubprocessAsync("git", args, { cwd: resolve(cwd), timeout });
  return { ok: !r.error && !r.signal && r.status === 0, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

export async function cleanupOrphanLoop2Worktrees(repoRoot, dataDir = defaultDataDir()) {
  const wtBase = join(resolve(dataDir), "loop2-worktrees");
  let removed = 0;
  if (!existsSync(wtBase) || isSymlink(wtBase)) return { removed };
  for (const e of readdirSync(wtBase, { withFileTypes: true })) {
    if (!ORPHAN_WT_RE.test(e.name) || e.isSymbolicLink()) continue;
    const full = join(wtBase, e.name);
    try { await gitAsync(repoRoot, ["worktree", "remove", "--force", full], 10_000); } catch {}
    try { rmSync(full, { recursive: true, force: true }); removed++; } catch {}
  }
  try { await gitAsync(repoRoot, ["worktree", "prune"], 10_000); } catch {}
  return { removed };
}

export async function runLoop2({
  cwd = process.cwd(),
  dataDir = defaultDataDir(),
  verifyCmd = "node test/tiers.mjs fast",
  allowSelfEdit = false,
  maxRounds = 4,
  maxSliceFiles = 4,
  strictRedGreen = true,
  quotaGuard = true,
  workerExecutor = null,
  env = process.env,
} = {}) {
  const root = resolve(cwd);
  if (hasUnsafePathSymlink(root) || hasUnsafePathSymlink(resolve(dataDir))) {
    return { ok: false, status: "error", error: "심볼릭 링크 경로는 허용되지 않습니다." };
  }
  await cleanupOrphanLoop2Worktrees(root, dataDir);
  const rulesRes = runDeclarativeRules(root);
  if (!rulesRes.passed) {
    return { ok: false, status: "rules_failed", rules: rulesRes, roundsExecuted: 0 };
  }
  const rounds = [];
  for (let round = 1; round <= Math.max(1, Number(maxRounds) || 1); round++) {
    const scope = selectNextScope({ repoRoot: root, allowSelfEdit, maxSliceFiles });
    if (scope.allCoveredAndClean) {
      return { ok: true, status: "converged", roundsExecuted: rounds.length, scope, rules: rulesRes, rounds };
    }
    if (quotaGuard) {
      const q = await probeNativeQuotaAsync({ env });
      if (!q.ok && q.exhausted) return { ok: true, status: "quota_paused", roundsExecuted: rounds.length, scope, quota: q, rounds };
    }
    if (typeof workerExecutor !== "function") {
      return { ok: false, status: "drifted_unsealed", roundsExecuted: rounds.length, scope, message: "변경된 파일이 있으나 workerExecutor가 지정되지 않았습니다. 검증 통과 후 `loop2 seal`로 봉인하세요." };
    }
    const wtDir = join(ensureDir(join(resolve(dataDir), "loop2-worktrees"), 0o700), `wt-${Date.now().toString(36)}-${round}`);
    const head = (await gitAsync(root, ["rev-parse", "HEAD"])).stdout;
    const addWt = await gitAsync(root, ["worktree", "add", "--detach", wtDir, head || "HEAD"]);
    if (!addWt.ok) return { ok: false, status: "worktree_error", error: addWt.stderr, roundsExecuted: rounds.length };
    try {
      const prompt = buildH0Prompt({ targetFiles: scope.targetFiles, verifyCmd, strictRedGreen });
      const wRes = await workerExecutor({ cwd: wtDir, prompt, targetFiles: scope.targetFiles, round });
      const diff = await gitAsync(wtDir, ["status", "--porcelain"]);
      if (!diff.stdout) {
        rounds.push({ round, targetFiles: scope.targetFiles, decision: "clean", summary: wRes?.summary ?? "clean" });
        writeTreeSeal(root, { allowSelfEdit, verifyCmd, head, filesToUpdate: scope.targetFiles });
        continue;
      }
      const ev = await evaluateCodeCandidate({ cwd: wtDir, verifyCmd, baseRef: head, dataDir, env });
      rounds.push({ round, targetFiles: scope.targetFiles, decision: ev.passed ? "evaluated_pass" : "keep_base", stage: ev.stage });
      if (!ev.passed) return { ok: false, status: "candidate_rejected", roundsExecuted: rounds.length, rounds };
      await gitAsync(wtDir, ["add", "-A"]);
      const patchRes = await gitAsync(wtDir, ["diff", "--cached"]);
      const filesRes = await gitAsync(wtDir, ["diff", "--cached", "--name-only"]);
      return {
        ok: true,
        status: "candidate_ready",
        roundsExecuted: rounds.length,
        changedFiles: filesRes.stdout ? filesRes.stdout.split(/\r?\n/).filter(Boolean) : [],
        patch: patchRes.stdout,
        rounds,
      };
    } finally {
      try { await gitAsync(root, ["worktree", "remove", "--force", wtDir], 10_000); } catch {}
      try { rmSync(wtDir, { recursive: true, force: true }); } catch {}
    }
  }
  const finalScope = selectNextScope({ repoRoot: root, allowSelfEdit, maxSliceFiles });
  return { ok: finalScope.allCoveredAndClean, status: finalScope.allCoveredAndClean ? "converged" : "max_rounds_reached", roundsExecuted: rounds.length, scope: finalScope, rounds };
}

export async function runCliLoop2(argv = [], { silent = false } = {}) {
  const sub = argv[0] || "status";
  let cwd = process.cwd(), dataDir = defaultDataDir(), verifyCmd = "node test/tiers.mjs fast";
  let allowSelfEdit = false, maxRounds = 4, maxSliceFiles = 4, strictRedGreen = true, quotaGuard = true;
  const sub2 = sub === "rules" ? (argv[1] || "check") : null;
  const startIdx = sub === "rules" ? 2 : 1;
  for (let i = startIdx; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--allow-self-edit") { allowSelfEdit = true; continue; }
    if (k === "--strict-red-green") { strictRedGreen = true; continue; }
    if (k === "--no-quota-guard") { quotaGuard = false; continue; }
    const v = argv[i + 1];
    if (v === undefined) break;
    if (k === "--cwd") cwd = v;
    else if (k === "--data-dir") dataDir = v;
    else if (k === "--verify-cmd") verifyCmd = v;
    else if (k === "--max-rounds") maxRounds = Math.max(1, Number(v) || 4);
    else if (k === "--max-slice-files") maxSliceFiles = Math.max(1, Number(v) || 4);
    else if (k === "--probe-width") { /* compat no-op */ }
    i++;
  }
  const root = resolve(cwd), dDir = resolve(dataDir);
  const emit = (payload, code = 0) => {
    if (!silent) process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return { code, payload };
  };
  if (sub === "rules") {
    const rules = runDeclarativeRules(root);
    return emit({ ok: rules.passed, action: `rules:${sub2}`, ...rules }, rules.passed ? 0 : 1);
  }
  if (sub === "seal") {
    const rules = runDeclarativeRules(root);
    if (!rules.passed) return emit({ ok: false, action: "seal", error: "선언적 규칙 위반으로 봉인할 수 없습니다.", rules }, 1);
    const head = (await gitAsync(root, ["rev-parse", "HEAD"])).stdout;
    const sealed = writeTreeSeal(root, { allowSelfEdit: true, verifyCmd, head });
    return emit({ ok: true, action: "seal", ...sealed }, 0);
  }
  if (sub === "dry-run" || sub === "status") {
    const seal = loadTreeSeal(root);
    const nextScope = selectNextScope({ repoRoot: root, allowSelfEdit, maxSliceFiles });
    const rules = runDeclarativeRules(root);
    return emit({ ok: rules.passed, action: sub, sealExists: seal.exists, sealedAt: seal.sealedAt, nextScope, rules }, rules.passed ? 0 : 1);
  }
  if (sub === "run") {
    const res = await runLoop2({ cwd: root, dataDir: dDir, verifyCmd, allowSelfEdit, maxRounds, maxSliceFiles, strictRedGreen, quotaGuard });
    return emit(res, res.ok ? 0 : 1);
  }
  return emit({ ok: false, error: `지원하지 않는 loop2 서브커맨드: ${sub}` }, 1);
}
