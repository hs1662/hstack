// 계층 4 HAM: 교차 감사 CLI (변경 파일과 HAM 계획 writeScope 정합성 검사)
import { fileURLToPath } from "node:url";
import { defaultDataDir, readJsonSafe, computeWorkspaceKey } from "../core/io.mjs";
import { readGitLedger } from "../governance/fact-ledger.mjs";
import { join, resolve } from "node:path";
export function runCrossAudit({ cwd = process.cwd(), dataDir = defaultDataDir() } = {}) {
  const git = readGitLedger(cwd);
  const wk = computeWorkspaceKey(cwd, git.gitRoot);
  const state = readJsonSafe(join(resolve(dataDir), "ham", wk, "state.json"), null);
  if (!state?.activePlan) {
    return { ok: true, status: "no_active_plan", outOfScope: [], dirtyCount: git.allDirtyFiles.length };
  }
  const allowed = new Set(state.activePlan.quark.units.flatMap((u) => u.writeScope));
  const outOfScope = git.allDirtyFiles.filter((f) => ![...allowed].some((s) => f === s || f.startsWith(`${s.replace(/\/$/, "")}/`)));
  return {
    ok: outOfScope.length === 0,
    status: outOfScope.length === 0 ? "aligned" : "scope_violation",
    runId: state.activePlan.runId,
    tier: state.activePlan.tier,
    outOfScope,
    dirtyCount: git.allDirtyFiles.length,
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const res = runCrossAudit({ cwd: process.argv[2] || process.cwd() });
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  process.exit(res.ok ? 0 : 1);
}
