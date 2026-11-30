// Completion receipts combine git tree facts with hook-measured oracles or a Tier 3 graph run.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { compileGraph, covers } from "../graph/admission.mjs";
import { canonical } from "../graph/fingerprint.mjs";
import { directory, optionalFile } from "../graph/gc.mjs";
import { readState } from "../graph/wal-store.mjs";
import { CROSS_AUDIT_KEY, isExemptDocOrAssetPath } from "../governance/constants.mjs";
import { readRegularFileBounded } from "../governance/fact-ledger.mjs";
import { readPlan, readRuns, safeSegment } from "./runs.mjs";
import { oracleKey, toGraphSpec } from "./tier.mjs";

// Read the same WAL as `graph status`. A run compiled with a different spec cannot certify the turn
// just by using its run ID. Repairs change physical IDs, but retain each logical unit's contract.
export async function readPlanRun(plan, { withLanding = false } = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(plan.runId ?? "")) throw new Error("계획에 유효한 Run ID가 없습니다.");
  // The CLI loads ledger code that imports treeOid; a static CLI import deadlocks its top-level await.
  const { resolveGraphPaths } = await import("../graph/cli.mjs");
  const { root } = await resolveGraphPaths({ workspace: plan.root }, { cwd: plan.root, env: process.env });
  // Landed is a WAL response, not a state field. Take its prefix before readState verifies the
  // journal; ignore an uncommitted tail, just as the engine does. Never infer landing from HEAD.
  let landing = null;
  if (withLanding) {
    const wal = await directory(root, ["runs", plan.runId, "wal"], false);
    const bytes = wal && await optionalFile(join(wal, "events.jsonl"));
    if (bytes) {
      const lines = bytes.toString("utf8").split("\n");
      lines.pop();
      for (const line of lines.reverse()) {
        const frame = JSON.parse(line);
        if (frame.type === "Published" || frame.type === "PublishRepaired") break;
        if (frame.type === "Landed") { landing = frame.body.response; break; }
      }
    }
  }
  const state = await readState(root, plan.runId);
  if (!state || state.schemaVersion !== 2 || state.runId !== plan.runId || state.workspace !== plan.root) {
    throw new Error("이 계획의 v2 Run을 찾지 못했습니다.");
  }
  const expected = compileGraph(toGraphSpec(plan.quark)).nodes;
  const expectedById = new Map(expected.map(u => [u.id, u]));
  const expandedDepLogicalIds = node =>
    [...new Set(node.dependsOn.flatMap(id => {
      const dep = state.nodes[id];
      return Array.isArray(dep?.mergedLogicalIds) && dep.mergedLogicalIds.length ? dep.mergedLogicalIds : [dep?.logicalId];
    }))].sort();
  if (Object.keys(state.logicalOutputMap).length !== expected.length || expected.some(unit => {
    const physicalId = state.logicalOutputMap[unit.id];
    const node = state.nodes[physicalId];
    if (!node || node.kind !== "write" || node.required === false || node.timeoutMs !== unit.timeoutMs) return true;
    const isMerged = Array.isArray(node.mergedLogicalIds) && node.mergedLogicalIds.length >= 2;
    if (!isMerged) {
      return node.logicalId !== unit.id ||
        canonical([node.writeScope, node.gateArgv]) !== canonical([unit.writeScope, unit.gateArgv]) ||
        canonical(expandedDepLogicalIds(node)) !== canonical(unit.dependsOn);
    }
    const uniqueMerged = [...new Set(node.mergedLogicalIds)];
    if (uniqueMerged.length !== node.mergedLogicalIds.length || !uniqueMerged.includes(unit.id)) return true;
    if (!uniqueMerged.every(id => state.logicalOutputMap[id] === physicalId)) return true;
    const members = uniqueMerged.map(id => expectedById.get(id));
    if (members.some(m => !m)) return true;
    const memberSet = new Set(uniqueMerged);
    const expectedWriteScope = [...new Set(members.flatMap(m => m.writeScope))].sort();
    const expectedDeps = [...new Set(members.flatMap(m => m.dependsOn).filter(d => !memberSet.has(d)))].sort();
    return members.some(m => canonical(m.gateArgv) !== canonical(node.gateArgv) || m.timeoutMs !== node.timeoutMs) ||
      canonical(node.writeScope) !== canonical(expectedWriteScope) ||
      canonical(expandedDepLogicalIds(node)) !== canonical(expectedDeps);
  })) throw new Error("Run의 단위나 게이트가 이 턴의 계획과 다릅니다.");
  return { root, state, landing };
}

const git = (root, args, env = process.env, timeout = 20_000, input = null) =>
  execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024,
    ...(input === null ? { stdio: ["ignore", "pipe", "pipe"] } : { input, stdio: ["pipe", "pipe", "pipe"] }) });
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// The tree as it is on disk, untracked ignored files excluded, without touching the user's index or refs.
// keepObjects false hashes into a scratch object store, for callers that compare OIDs and never read the tree back.
// onEntries receives the NUL-separated `mode oid stage<TAB>path` listing the nested-repository check reads anyway.
export function treeOid(root, { keepObjects = true, timeoutMs = 20_000, onEntries = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hstack-tree-"));
  try {
    // An index that starts empty has no stat cache and no assume-unchanged or skip-worktree flag to hide content behind.
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    if (!keepObjects) {
      const inherited = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
      const objects = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], process.env, timeoutMs).trim();
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [objects, ...(inherited ? [inherited] : [])].join(delimiter);
      env.GIT_OBJECT_DIRECTORY = join(dir, "objects");
      mkdirSync(env.GIT_OBJECT_DIRECTORY);
    }
    git(root, ["add", "-A", "--", "."], env, timeoutMs);
    // An empty index makes add skip a tracked file that an ignore rule matches, yet git status still reports its changes.
    const trackedIgnored = git(root, ["ls-files", "-z", "-ci", "--exclude-standard"], process.env, timeoutMs);
    // update-index takes each name literally and skips a deleted one, where add -f reads globs and aborts on a missing path.
    if (trackedIgnored) git(root, ["update-index", "--add", "--remove", "-z", "--stdin"], env, timeoutMs, trackedIgnored);
    // Git records a submodule or nested repository as its HEAD commit only, so this tree cannot vouch for the files inside it.
    const entries = git(root, ["ls-files", "-s", "-z"], env, timeoutMs);
    if (/(?:^|\0)160000 /.test(entries)) throw new Error("work tree holds a nested repository the tree cannot measure");
    const tree = git(root, ["write-tree"], env, timeoutMs).trim();
    onEntries?.(entries);
    return tree;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function oracleDigest(root, tree, gateArgv, oracleScope) {
  return sha256(`${canonical(gateArgv)}\0${git(root, ["ls-tree", "-r", "-z", tree, "--", ...oracleScope])}`);
}

export function changedPaths(root, from, to) {
  return from === to ? [] : git(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to]).split("\0").filter(Boolean);
}

const isCode = (path) => !isExemptDocOrAssetPath(path);
const inScope = (scopes, path) => scopes.some((scope) => covers(scope, path));

const measures = (r, key) => (r.oracleKeys ?? [r.oracleKey]).includes(key);

// Per oracle, the runs since its latest pin. Two starts of one oracle open at once void both: they cannot be told apart.
function oracleRuns(runs, key) {
  const pins = runs.filter((r) => r.kind === "pin" && r.oracleKey === key);
  const pin = pins.at(-1) ?? null;
  const after = runs.filter((r) => !pin || r.line > pin.line);
  const voided = new Set();
  const open = [];
  for (const r of after) {
    if (r.kind === "oracle_start" && measures(r, key)) {
      if (open.length > 0) for (const s of [...open, r]) voided.add(s.line);
      open.push(r);
    } else if (r.kind === "oracle_end" && measures(r, key)) {
      const i = open.findIndex((s) => s.line === r.startLine);
      if (i >= 0) open.splice(i, 1);
    }
  }
  // A start paired by its tool call id is never ambiguous, however many others were open.
  for (const r of after) if (r.kind === "oracle_end" && r.byId) voided.delete(r.startLine);
  const ends = after.filter((r) => r.kind === "oracle_end" && measures(r, key) && !voided.has(r.startLine));
  return { pin, ends };
}

// Pure. plan: stored ham_plan record; runs: this plan's run lines; changed: paths changed since the plan's base tree;
// digests: oracle digests at the current tree, by unit; tree: the current tree OID. Rows run top to bottom and the first match wins.
export function judgeReceipt({ plan, runs, changed, digests, tree, run = null }) {
  const declared = plan.tier;
  const oracleScopes = plan.oracles.flatMap((o) => o.oracleScope);
  const writeScopes = plan.quark.units.flatMap((u) => u.writeScope);
  const codeChanged = changed.filter((p) => isCode(p) && !inScope(oracleScopes, p));
  const observed = declared === 1 && codeChanged.length >= 2 ? 2 : declared;
  const lastWrite = runs.filter((r) => r.kind === "write").at(-1)?.line ?? -1;
  // A green baseline must come before the plan's first write of any kind. The model picks oracle scopes, so no write can
  // be trusted to be "only a test"; the skill orders green units first instead.
  const firstWrite = runs.find((r) => r.kind === "write")?.line ?? Infinity;
  const oracles = (run ? [] : plan.oracles).map((o) => {
    const { pin, ends } = oracleRuns(runs, o.key);
    const passes = ends.filter((e) => e.ok);
    const post = passes.at(-1) ?? null;
    return {
      unit: o.unit, commandLine: o.commandLine, expect: o.expect, oracleDigest: pin?.oracleDigest ?? null,
      pinLine: pin?.line ?? null, latest: ends.at(-1) ?? null, post,
      sawRed: Boolean(post && ends.some((e) => !e.ok && e.line < post.line)),
      sawBaseline: passes.some((e) => e.line < firstWrite),
      mutated: Boolean(pin) && digests[o.key] !== pin.oracleDigest,
    };
  });
  const verdict = (() => {
    if (run && (run.status !== "completed" || !run.accepted)) return "RUN_INCOMPLETE";
    if (run && !run.landed) return "NOT_LANDED";
    if (oracles.some((o) => o.pinLine === null)) return "NOT_PINNED";
    if (oracles.some((o) => !o.post)) return "NO_RUN";
    if (oracles.some((o) => !o.latest.ok)) return "FAIL";
    // The tree recorded at the pass catches writes no hook saw, such as a background shell finishing later.
    if (oracles.some((o) => o.post.line < lastWrite || !o.post.tree || o.post.tree !== tree)) return "STALE";
    if (oracles.some((o) => o.mutated)) return "ORACLE_MUTATED";
    if (declared === 2 && oracles.some((o) => o.expect === "red" && !o.sawRed)) return "NO_RED";
    if (declared === 2 && oracles.some((o) => o.expect === "green" && !o.sawBaseline)) return "NO_BASELINE";
    if (changed.some((p) => !inScope([...writeScopes, ...oracleScopes], p))) return "SCOPE_DRIFT";
    if (!run && oracles.length === 0 && changed.some(isCode)) return "NO_ORACLE";
    return "PASS";
  })();
  const scopeDrift = changed.filter((p) => !inScope([...writeScopes, ...oracleScopes], p));
  return {
    v: 1, kind: "hstack.receipt", planId: plan.planId, tier: { declared, observed }, changed, scopeDrift, lastWriteLine: lastWrite,
    oracles: oracles.map(({ unit, commandLine, expect, oracleDigest, pinLine, post }) => ({ unit, commandLine, expect, oracleDigest, pinLine, postLine: post?.line ?? null })),
    run, verdict,
  };
}

// Only a completed, hook-measured invocation unlocks the per-plan result file.
function measuredAudit(dataDir, planId, runs, tree) {
  const starts = new Set();
  let end;
  for (const r of runs) {
    if (r.kind === "oracle_start" && Array.isArray(r.oracleKeys) && r.oracleKeys.includes(CROSS_AUDIT_KEY)) starts.add(r.line);
    if (r.kind === "oracle_end" && starts.has(r.startLine)) { end = r; break; }
  }
  if (!end) return {};
  const fallback = (code = "no_verdict") => ({ audit: { mode: "same-host", crossAttempt: `error:${code}` } });
  if (safeSegment(planId) !== planId) return fallback();
  // A 64 KiB body can expand sixfold when JSON-escaped.
  const limit = 400 * 1024;
  const file = readRegularFileBounded(join(dataDir, "ham", "audits", `${planId}.json`), { maxBytes: limit, maxLineChars: limit });
  if (!file.ok) return fallback();
  let result;
  try { result = JSON.parse(file.text); } catch { return fallback(); }
  if (result?.planId !== planId || typeof result.tree !== "string" || !result.tree) return fallback();
  const passed = result.status === "pass";
  if (end.ok !== passed) return fallback();
  if (result.status === "error") return fallback(["no_binary", "not_logged_in", "timeout", "mutated"].includes(result.code) ? result.code : "no_verdict");
  if (!["pass", "reject"].includes(result.status) || !["agy", "claude"].includes(result.auditor)) return fallback();
  const audit = { mode: "cross", auditor: result.auditor, verdict: passed ? "PASS" : "REJECT" };
  if (result.tree !== tree || (passed && end.tree !== tree)) audit.stale = true;
  // A retry cannot refresh the single result for the turn. Use the earliest possible launch.
  return { auditStartLine: starts.values().next().value, audit };
}

export function sealReceipt(receipt) {
  const body = { ...receipt, issuedAt: new Date().toISOString() };
  return { ...body, digest: sha256(canonical(body)) };
}

// Keep the non-graph gate synchronous. Only Tier 3 waits for the authenticated WAL/CAS read.
// Any failure to compute a receipt is a rejection, never a fallback to transcript checks.
export function computeTurnReceipt({ dataDir, conversationKey, turn }) {
  const plan = readPlan(dataDir, conversationKey, turn);
  if (!plan || (!plan.receiptLocked && ![1, 2, 3].includes(plan.tier))) return null;
  const onError = error => ({ v: 1, kind: "hstack.receipt", planId: plan.planId, verdict: "RECEIPT_ERROR",
    error: String(error?.message ?? error), tier: { declared: plan.tier, observed: plan.tier }, digest: "" });
  if (plan.tier === 3 && !plan.receiptLocked) {
    return readPlanRun(plan, { withLanding: true }).then(({ state, landing }) => {
      const current = readPlan(dataDir, conversationKey, turn);
      if (current?.runId !== state.runId || current.tier !== 3 || current.receiptLocked) throw new Error("Run 조회 중 계획이 바뀌었습니다.");
      const units = {};
      for (const id of Object.values(state.logicalOutputMap)) {
        const status = state.nodes[id].status;
        units[status] = (units[status] ?? 0) + 1;
      }
      return issue({ id: state.runId, status: state.status, accepted: state.acceptedTip ?? null,
        landed: landing?.newHead ?? null, mode: landing?.mode ?? null, units,
        rounds: current.rounds.filter(r => r.runId === state.runId).length });
    }).catch(onError);
  }
  try { return issue(null); } catch (error) { return onError(error); }

  function issue(run) {
    if (!plan.baseTree) throw new Error("plan has no base tree");
    const tree = treeOid(plan.root);
    const runs = readRuns(dataDir, conversationKey).filter((r) => r.planId === plan.planId);
    const digests = run ? {} : Object.fromEntries(plan.quark.units.filter((u) => u.gateArgv)
      .map((u) => [oracleKey(u), oracleDigest(plan.root, tree, u.gateArgv, u.oracleScope)]));
    const receipt = sealReceipt({ ...judgeReceipt({ plan, runs, changed: changedPaths(plan.root, plan.baseTree, tree), digests, tree, run }),
      ...measuredAudit(dataDir, plan.planId, runs, tree), base: { head: plan.head, tree: plan.baseTree }, tree });
    const dir = join(dataDir, "receipts", safeSegment(conversationKey));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${receipt.digest}.json`), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "w" });
    return receipt;
  }
}
