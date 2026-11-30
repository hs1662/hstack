import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { handleClaude } from "../scripts/hooks/claude.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { recordPersistentAntigen } from "../scripts/v1/antigen-store.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TLA_SPEC = join(ROOT, "docs", "formal", "HstackV1Kernel.tla");
const TLA_CFG = join(ROOT, "docs", "formal", "HstackV1Kernel.cfg");
const TLA_JAR = process.env.TLA2TOOLS || "/opt/tla/tla2tools.jar";

const REQUIRED_INVARIANTS = [
  "TypeOK",
  "WorktreeSlotBound",
  "NoOrphanedConflictWorktree",
  "LandedNeverExceedsAccepted",
  "MergeDepthBounded",
  "CircuitBreakerEnforced",
  "Tier1RequiresPostWriteAudit",
  "Tier3RequiresLandedTip",
  "PinnedSnapshotSurvivesClear",
];

// 1:1 pure-Node exhaustive BFS mirror of docs/formal/HstackV1Kernel.tla so formal invariants
// remain verified even on environments without a JVM/TLC installation.
function runExhaustiveKernelBfs({ maxOpenWorktrees = 2, maxMergeDepth = 2, maxTip = 2, maxSnaps = 1 } = {}) {
  const NODES = ["n1", "n2"];
  const SNAPS = ["s1", "s2"];
  const activeWorktreeStates = new Set(["claimed", "running", "integrating"]);
  const terminalOrHeldStates = new Set(["held_conflict", "failed_logic", "accepted", "superseded_by_repair"]);

  const computeRunStatus = (ns) => {
    const vals = Object.values(ns);
    if (vals.every((v) => v === "accepted" || v === "superseded_by_repair")) return "completed";
    if (vals.some((v) => v === "failed_logic" || v === "held_conflict")) return "held";
    return "open";
  };

  const encode = (s) =>
    [
      s.nodeStatus.n1,
      s.nodeStatus.n2,
      s.openWorktrees,
      s.pendingPublish,
      s.acceptedTip,
      s.landedTip,
      s.mergeDepth,
      s.runStatus,
      s.tier3Active ? 1 : 0,
      s.cbState,
      s.lastWriteCbState,
      s.dirtyTier1 ? 1 : 0,
      s.postWriteAudit,
      s.gateVerdict,
      s.pinnedSnapshots.join(","),
      s.unpinnedCount,
      s.homeostasisAlarm ? 1 : 0,
    ].join("|");

  const checkInvariants = (s) => {
    const activeCount = NODES.filter((n) => activeWorktreeStates.has(s.nodeStatus[n])).length;
    if (s.openWorktrees < 0 || s.openWorktrees > maxOpenWorktrees || s.openWorktrees !== activeCount) {
      return "WorktreeSlotBound";
    }
    if (NODES.every((n) => terminalOrHeldStates.has(s.nodeStatus[n])) && s.openWorktrees !== 0) {
      return "NoOrphanedConflictWorktree";
    }
    if (s.landedTip > s.acceptedTip) return "LandedNeverExceedsAccepted";
    if (s.mergeDepth > maxMergeDepth) return "MergeDepthBounded";
    if (s.lastWriteCbState === "blocked" || s.lastWriteCbState === "rethink_unvoted") {
      return "CircuitBreakerEnforced";
    }
    if (s.gateVerdict === "pass" && s.dirtyTier1 && s.postWriteAudit !== "passed") {
      return "Tier1RequiresPostWriteAudit";
    }
    if (
      s.gateVerdict === "pass" &&
      s.tier3Active &&
      !(s.runStatus === "completed" && s.landedTip === s.acceptedTip && s.acceptedTip > 0)
    ) {
      return "Tier3RequiresLandedTip";
    }
    if (s.homeostasisAlarm && s.pinnedSnapshots.length === 0) {
      return "PinnedSnapshotSurvivesClear";
    }
    return null;
  };

  const cloneWithNode = (s, updates, patch = {}) => {
    const nodeStatus = { ...s.nodeStatus, ...updates };
    return { ...s, nodeStatus, runStatus: computeRunStatus(nodeStatus), ...patch };
  };

  const nextStates = (s) => {
    const out = [];
    for (const n of NODES) {
      const st = s.nodeStatus[n];
      if (st === "pending" && s.openWorktrees < maxOpenWorktrees && s.pendingPublish === "NONE") {
        out.push(cloneWithNode(s, { [n]: "claimed" }, { openWorktrees: s.openWorktrees + 1 }));
      }
      if (st === "claimed") {
        out.push({ ...s, nodeStatus: { ...s.nodeStatus, [n]: "running" } });
      }
      if (st === "running" && s.openWorktrees > 0) {
        out.push({ ...s, nodeStatus: { ...s.nodeStatus, [n]: "sealed" }, openWorktrees: s.openWorktrees - 1 });
      }
      if (st === "sealed" && s.pendingPublish === "NONE" && s.openWorktrees < maxOpenWorktrees) {
        out.push({ ...s, nodeStatus: { ...s.nodeStatus, [n]: "integrating" }, openWorktrees: s.openWorktrees + 1 });
      }
      if (st === "integrating" && s.pendingPublish === "NONE" && s.acceptedTip < maxTip) {
        out.push({ ...s, pendingPublish: n });
      }
      if (st === "integrating" && s.pendingPublish === n && s.openWorktrees > 0 && s.acceptedTip < maxTip) {
        out.push(
          cloneWithNode(
            s,
            { [n]: "accepted" },
            {
              openWorktrees: s.openWorktrees - 1,
              pendingPublish: "NONE",
              acceptedTip: s.acceptedTip + 1,
              gateVerdict: "none",
            },
          ),
        );
      }
      if (st === "integrating" && s.pendingPublish === "NONE" && s.openWorktrees > 0) {
        out.push(cloneWithNode(s, { [n]: "failed_logic" }, { openWorktrees: s.openWorktrees - 1 }));
        out.push(cloneWithNode(s, { [n]: "held_conflict" }, { openWorktrees: s.openWorktrees - 1 }));
      }
      if (st === "failed_logic" && s.pendingPublish === "NONE") {
        out.push(cloneWithNode(s, { [n]: "pending" }));
      }
    }
    if (
      s.nodeStatus.n1 === "held_conflict" &&
      s.nodeStatus.n2 === "held_conflict" &&
      s.pendingPublish === "NONE" &&
      s.mergeDepth < maxMergeDepth
    ) {
      out.push(cloneWithNode(s, { n1: "pending", n2: "superseded_by_repair" }, { mergeDepth: s.mergeDepth + 1 }));
      out.push(cloneWithNode(s, { n2: "pending", n1: "superseded_by_repair" }, { mergeDepth: s.mergeDepth + 1 }));
    }
    if (s.runStatus === "completed" && s.pendingPublish === "NONE" && s.acceptedTip > 0 && s.landedTip < s.acceptedTip) {
      out.push({ ...s, landedTip: s.acceptedTip });
    }
    if (s.cbState === "clear") {
      out.push({ ...s, cbState: "blocked", gateVerdict: "none" });
    }
    if (s.cbState === "blocked") {
      out.push({ ...s, cbState: "unlocked_for_digest" });
      out.push({ ...s, cbState: "rethink_unvoted" });
    }
    if (s.cbState === "rethink_unvoted") {
      out.push({ ...s, cbState: "unlocked_for_digest" });
    }
    if (s.cbState === "clear" || s.cbState === "unlocked_for_digest") {
      out.push({ ...s, lastWriteCbState: s.cbState, dirtyTier1: true, postWriteAudit: "none", gateVerdict: "none", cbState: "clear" });
    }
    if (s.dirtyTier1 && s.postWriteAudit !== "passed") {
      out.push({ ...s, postWriteAudit: "passed" });
    }
    if (s.dirtyTier1 && s.postWriteAudit !== "rejected") {
      out.push({ ...s, postWriteAudit: "rejected", gateVerdict: "reject" });
    }
    if (s.dirtyTier1 && s.postWriteAudit === "none") {
      out.push({ ...s, gateVerdict: "escalate" });
    }
    if (
      s.cbState === "rethink_unvoted" ||
      (s.dirtyTier1 && s.postWriteAudit === "rejected") ||
      (s.tier3Active && (s.runStatus !== "completed" || s.landedTip !== s.acceptedTip || s.acceptedTip === 0))
    ) {
      out.push({ ...s, gateVerdict: "reject" });
    }
    if (
      s.cbState !== "rethink_unvoted" &&
      (!s.dirtyTier1 || s.postWriteAudit === "passed") &&
      (!s.tier3Active || (s.runStatus === "completed" && s.landedTip === s.acceptedTip && s.acceptedTip > 0))
    ) {
      out.push({ ...s, gateVerdict: "pass" });
    }
    if (!s.homeostasisAlarm) {
      for (const snap of SNAPS) {
        const pinned = [...new Set([...s.pinnedSnapshots, snap])].sort();
        out.push({ ...s, homeostasisAlarm: true, pinnedSnapshots: pinned });
      }
    }
    if (s.unpinnedCount < maxSnaps) {
      out.push({ ...s, unpinnedCount: s.unpinnedCount + 1 });
    }
    if (s.unpinnedCount > 0) {
      out.push({ ...s, unpinnedCount: 0 });
    }
    for (const snap of s.pinnedSnapshots) {
      if (!s.homeostasisAlarm || s.pinnedSnapshots.length > 1) {
        out.push({ ...s, pinnedSnapshots: s.pinnedSnapshots.filter((x) => x !== snap) });
      }
    }
    if (s.gateVerdict === "pass") {
      out.push(s);
    }
    return out;
  };

  const init = {
    nodeStatus: { n1: "pending", n2: "pending" },
    openWorktrees: 0,
    pendingPublish: "NONE",
    acceptedTip: 0,
    landedTip: 0,
    mergeDepth: 0,
    runStatus: "open",
    tier3Active: true,
    cbState: "clear",
    lastWriteCbState: "NONE",
    dirtyTier1: false,
    postWriteAudit: "none",
    gateVerdict: "none",
    pinnedSnapshots: [],
    unpinnedCount: 0,
    homeostasisAlarm: false,
  };

  const visited = new Set([encode(init)]);
  const queue = [init];
  let head = 0;
  let transitions = 0;
  let deadlocks = 0;
  let reachedPass = false;
  let reachedMerge = false;
  let reachedHomeostasisClear = false;

  while (head < queue.length) {
    const cur = queue[head++];
    const violated = checkInvariants(cur);
    if (violated) {
      return { ok: false, violated, distinctStates: visited.size, transitions, deadlocks };
    }
    if (cur.gateVerdict === "pass") reachedPass = true;
    if (cur.mergeDepth > 0) reachedMerge = true;
    if (cur.homeostasisAlarm && cur.unpinnedCount === 0 && cur.pinnedSnapshots.length > 0) {
      reachedHomeostasisClear = true;
    }
    const nexts = nextStates(cur);
    if (nexts.length === 0) {
      deadlocks += 1;
      return { ok: false, violated: "NoDeadlock", distinctStates: visited.size, transitions, deadlocks };
    }
    for (const nxt of nexts) {
      transitions += 1;
      const key = encode(nxt);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push(nxt);
      }
    }
  }

  return {
    ok: true,
    violated: null,
    distinctStates: visited.size,
    transitions,
    deadlocks,
    reachedPass,
    reachedMerge,
    reachedHomeostasisClear,
  };
}

describe("Phase 5: TLA+ Formal Model Check & Dual-Host v1.0 Symmetry", () => {
  it("contains valid HstackV1Kernel.tla and .cfg declaring all 9 safety invariants", () => {
    assert.equal(existsSync(TLA_SPEC), true, "docs/formal/HstackV1Kernel.tla must exist");
    assert.equal(existsSync(TLA_CFG), true, "docs/formal/HstackV1Kernel.cfg must exist");
    const spec = readFileSync(TLA_SPEC, "utf8");
    const cfg = readFileSync(TLA_CFG, "utf8");
    assert.match(spec, /---- MODULE HstackV1Kernel ----/);
    for (const inv of REQUIRED_INVARIANTS) {
      assert.match(spec, new RegExp(`^${inv}\\s*==`, "m"), `missing invariant definition: ${inv}`);
      assert.match(cfg, new RegExp(`^INVARIANT\\s+${inv}$`, "m"), `missing cfg INVARIANT: ${inv}`);
    }
    for (const action of [
      "ClaimWriter",
      "HoldConflictAndAutoRelease",
      "CoDesignMerge",
      "LandRun",
      "DestructiveEditBlocked",
      "VerifyCompletionPass",
      "HomeostasisTripSavePinned",
      "ClearUnpinned",
      "Done",
    ]) {
      assert.match(spec, new RegExp(`^${action}\\b`, "m"), `missing TLA+ action: ${action}`);
    }
  });

  it("passes exhaustive BFS state-space verification across all 9 invariants with zero deadlocks", () => {
    const result = runExhaustiveKernelBfs({ maxOpenWorktrees: 2, maxMergeDepth: 1, maxTip: 2, maxSnaps: 1 });
    assert.equal(result.ok, true, `invariant violated: ${result.violated}`);
    assert.equal(result.deadlocks, 0);
    assert.ok(result.distinctStates > 500, `expected nontrivial state space, got ${result.distinctStates}`);
    assert.equal(result.reachedPass, true);
    assert.equal(result.reachedMerge, true);
    assert.equal(result.reachedHomeostasisClear, true);
  });

  it("passes official SANY syntax check and TLC exhaustive model checking when Java + tla2tools.jar are installed", async (t) => {
    if (!existsSync(TLA_JAR)) {
      t.skip(`tla2tools.jar not installed at ${TLA_JAR}`);
      return;
    }
    let hasJava = false;
    try {
      await execFileAsync("java", ["-version"], { timeout: 5000 });
      hasJava = true;
    } catch {
      hasJava = false;
    }
    if (!hasJava) {
      t.skip("java runtime not available");
      return;
    }

    const sany = await execFileAsync("java", ["-cp", TLA_JAR, "tla2sany.SANY", TLA_SPEC], {
      cwd: ROOT,
      timeout: 15000,
    });
    assert.match(sany.stdout + sany.stderr, /Semantic processing of module HstackV1Kernel/);

    const metaDir = await mkdtemp(join(tmpdir(), "hstack-tlc-"));
    try {
      const tlc = await execFileAsync(
        "java",
        [
          "-XX:+UseParallelGC",
          "-cp",
          TLA_JAR,
          "tlc2.TLC",
          "-workers",
          "1",
          "-metadir",
          metaDir,
          "-config",
          TLA_CFG,
          TLA_SPEC,
        ],
        { cwd: ROOT, timeout: 25000, maxBuffer: 4 * 1024 * 1024 },
      );
      const output = tlc.stdout + tlc.stderr;
      assert.match(output, /Model checking completed\. No error has been found\./);
    } finally {
      await rm(metaDir, { recursive: true, force: true });
    }
  });

  it("enforces antigen-escalated circuit-breaker symmetry on both Agy and Claude PreToolUse hooks", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "hstack-phase5-sym-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dataDir = join(dir, "data");
    const targetFile = "auth/session.mjs";
    const lines = Array.from({ length: 30 }, (_, i) => `export const guard_${i} = ${i};`).join("\n") + "\n";
    const truncated = Array.from({ length: 14 }, (_, i) => `export const guard_${i} = ${i};`).join("\n") + "\n";

    // Seed persistent antigen memory for auth/session.mjs so deletion threshold halves (25 -> 12).
    for (let i = 0; i < 3; i += 1) {
      recordPersistentAntigen({
        cwd: dir,
        gitRoot: dir,
        dataDir,
        path: targetFile,
        signature: "circuit_breaker:sensitive_mass_deletion",
        severity: 1.5,
      });
    }

    const priorData = process.env.PLUGIN_DATA;
    const priorClaudeData = process.env.CLAUDE_PLUGIN_DATA;
    process.env.PLUGIN_DATA = dataDir;
    process.env.CLAUDE_PLUGIN_DATA = dataDir;
    t.after(() => {
      if (priorData === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = priorData;
      if (priorClaudeData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
      else process.env.CLAUDE_PLUGIN_DATA = priorClaudeData;
    });

    const agyRes = handlePreToolGate(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "sym-agy",
        cwd: dir,
        toolCall: { name: "edit_file", args: { Path: join(dir, targetFile), Target: lines, Replacement: truncated } },
      }),
      {
        dataDir,
        gitRoot: dir,
        ledger: { transcriptAvailable: true, sessionRole: "main", turnStartStepIndex: 0, turnPreflightChallenges: [], turnUserVotes: [] },
        existingContentsByPath: new Map([[targetFile, { content: lines, effectivePath: targetFile }]]),
      },
    );
    assert.equal(agyRes.decision, "deny");

    // Claude PreToolUse with Write on the same antigen-hardened file (16 net lines deleted > halved threshold 12).
    const claudeTranscript = join(dir, "claude-sym.jsonl");
    const fs = await import("node:fs/promises");
    await fs.mkdir(join(dir, "auth"), { recursive: true });
    await fs.writeFile(join(dir, targetFile), lines, "utf8");
    await fs.writeFile(
      claudeTranscript,
      JSON.stringify({ type: "user", sessionId: "sym-claude", message: { role: "user", content: "인증 세션을 정리해 줘" } }) + "\n",
      "utf8",
    );

    const claudeRes = handleClaude(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "sym-claude",
        cwd: dir,
        transcript_path: claudeTranscript,
        tool_name: "Write",
        tool_input: { file_path: join(dir, targetFile), content: truncated },
      }),
      "PreToolUse",
    );
    assert.equal(claudeRes.hookSpecificOutput?.permissionDecision, "deny");
  });
});
