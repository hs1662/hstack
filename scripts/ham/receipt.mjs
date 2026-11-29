// Completion receipts for plans of tier 1 and 2: git tree facts plus the hook-written run log.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { covers } from "../graph/admission.mjs";
import { canonical } from "../graph/fingerprint.mjs";
import { isExemptDocOrAssetPath } from "../governance/constants.mjs";
import { readPlan, readRuns, safeSegment } from "./runs.mjs";
import { oracleKey } from "./tier.mjs";

const git = (root, args, env = process.env) =>
  execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8", timeout: 20_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// The tree as it is on disk, ignored files excluded, without touching the user's index or refs.
export function treeOid(root) {
  const dir = mkdtempSync(join(tmpdir(), "hstack-tree-"));
  try {
    const index = join(dir, "index");
    const real = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).trim();
    if (existsSync(real)) copyFileSync(real, index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    git(root, ["add", "-A", "--", "."], env);
    return git(root, ["write-tree"], env).trim();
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
export function judgeReceipt({ plan, runs, changed, digests, tree }) {
  const declared = plan.tier;
  const oracleScopes = plan.oracles.flatMap((o) => o.oracleScope);
  const writeScopes = plan.quark.units.flatMap((u) => u.writeScope);
  const codeChanged = changed.filter((p) => isCode(p) && !inScope(oracleScopes, p));
  const observed = declared === 1 && codeChanged.length >= 2 ? 2 : declared;
  const lastWrite = runs.filter((r) => r.kind === "write").at(-1)?.line ?? -1;
  // A green baseline must come before the plan's first write of any kind. The model picks oracle scopes, so no write can
  // be trusted to be "only a test"; the skill orders green units first instead.
  const firstWrite = runs.find((r) => r.kind === "write")?.line ?? Infinity;
  const oracles = plan.oracles.map((o) => {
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
    if (oracles.some((o) => o.pinLine === null)) return "NOT_PINNED";
    if (oracles.some((o) => !o.post)) return "NO_RUN";
    if (oracles.some((o) => !o.latest.ok)) return "FAIL";
    // The tree recorded at the pass catches writes no hook saw, such as a background shell finishing later.
    if (oracles.some((o) => o.post.line < lastWrite || !o.post.tree || o.post.tree !== tree)) return "STALE";
    if (oracles.some((o) => o.mutated)) return "ORACLE_MUTATED";
    if (declared === 2 && oracles.some((o) => o.expect === "red" && !o.sawRed)) return "NO_RED";
    if (declared === 2 && oracles.some((o) => o.expect === "green" && !o.sawBaseline)) return "NO_BASELINE";
    if (changed.some((p) => !inScope([...writeScopes, ...oracleScopes], p))) return "SCOPE_DRIFT";
    if (oracles.length === 0 && changed.some(isCode)) return "NO_ORACLE";
    return "PASS";
  })();
  const scopeDrift = changed.filter((p) => !inScope([...writeScopes, ...oracleScopes], p));
  return {
    v: 1, kind: "hstack.receipt", planId: plan.planId, tier: { declared, observed }, changed, scopeDrift, lastWriteLine: lastWrite,
    oracles: oracles.map(({ unit, commandLine, expect, oracleDigest, pinLine, post }) => ({ unit, commandLine, expect, oracleDigest, pinLine, postLine: post?.line ?? null })),
    verdict,
  };
}

export function sealReceipt(receipt) {
  const body = { ...receipt, issuedAt: new Date().toISOString() };
  return { ...body, digest: sha256(canonical(body)) };
}

// The receipt for this turn's plan, or null when the turn has no plan the receipt covers yet (tier 0 and 3).
// Any failure to compute it is a verdict, never a silent fall back to the transcript checks.
export function computeTurnReceipt({ dataDir, conversationKey, turn }) {
  const plan = readPlan(dataDir, conversationKey, turn);
  if (!plan || !(plan.receiptLocked || plan.tier === 1 || plan.tier === 2)) return null;
  try {
    if (!plan.baseTree) throw new Error("plan has no base tree");
    const tree = treeOid(plan.root);
    const runs = readRuns(dataDir, conversationKey).filter((r) => r.planId === plan.planId);
    const digests = Object.fromEntries(plan.quark.units.filter((u) => u.gateArgv)
      .map((u) => [oracleKey(u), oracleDigest(plan.root, tree, u.gateArgv, u.oracleScope)]));
    const receipt = sealReceipt({ ...judgeReceipt({ plan, runs, changed: changedPaths(plan.root, plan.baseTree, tree), digests, tree }),
      base: { head: plan.head, tree: plan.baseTree }, tree });
    const dir = join(dataDir, "receipts", safeSegment(conversationKey));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${receipt.digest}.json`), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "w" });
    return receipt;
  } catch (error) {
    return { v: 1, kind: "hstack.receipt", planId: plan.planId, verdict: "RECEIPT_ERROR", error: String(error?.message ?? error), tier: { declared: plan.tier, observed: plan.tier }, digest: "" };
  }
}
