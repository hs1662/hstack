// Worktree measurements around shell calls: the completion gate reads them to tell which call changed the tree.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { treeOid } from "../ham/receipt.mjs";
import { safeSegment } from "../ham/runs.mjs";
import { readHeadInGitRoot, resolveGitRootFast } from "./fact-ledger.mjs";

// Each git call gets this long; a slow repository leaves the call unmeasured instead of stalling the hook.
const MEASURE_TIMEOUT_MS = 1000;
const recordsPath = (dataDir, conversationKey) => join(dataDir, "shell-trees", `${safeSegment(conversationKey)}.jsonl`);

export function readShellTreeRecords(dataDir, conversationKey) {
  let text;
  try {
    text = readFileSync(recordsPath(dataDir, conversationKey), "utf8");
  } catch {
    return [];
  }
  const records = [];
  for (const raw of text.split("\n")) {
    try {
      const record = JSON.parse(raw);
      if (record && typeof record.id === "string" && (record.phase === "before" || record.phase === "after")) records.push(record);
    } catch {}
  }
  return records;
}

// One O_APPEND write per line, so concurrent hook processes never interleave inside a record.
function append(dataDir, conversationKey, record) {
  mkdirSync(join(dataDir, "shell-trees"), { recursive: true });
  appendFileSync(recordsPath(dataDir, conversationKey), `${JSON.stringify({ ...record, at: new Date().toISOString() })}\n`, { encoding: "utf8", flag: "a" });
}

function measure(dataDir, conversationKey, id, phase, cwd) {
  const root = resolveGitRootFast(cwd);
  if (!root) return false;
  const tree = treeOid(root, { keepObjects: false, timeoutMs: MEASURE_TIMEOUT_MS });
  const head = readHeadInGitRoot(root);
  append(dataDir, conversationKey, { id, phase, root, tree, head });
  return true;
}

// A failure before the call leaves no record, which the gate reads as an unmeasured call.
export function recordShellTreeBefore({ dataDir, conversationKey, toolUseId, cwd }) {
  try {
    return Boolean(toolUseId && cwd) && measure(dataDir, conversationKey, String(toolUseId), "before", cwd);
  } catch {
    return false;
  }
}

// Only a call measured before it ran is measured after, so read-only and background calls cost one file read.
// The after line is appended even when the id already has one, so a line the command forged leaves three and voids the call.
// unmeasurable: the call returned before its command finished, so the tree now says nothing about what it will write.
export function recordShellTreeAfter({ dataDir, conversationKey, toolUseId, cwd, unmeasurable = false }) {
  const id = String(toolUseId ?? "");
  try {
    if (!id || !cwd) return false;
    if (!readShellTreeRecords(dataDir, conversationKey).some((record) => record.id === id && record.phase === "before")) return false;
  } catch {
    return false;
  }
  try {
    if (!unmeasurable && measure(dataDir, conversationKey, id, "after", cwd)) return true;
  } catch {}
  // A failed measurement still leaves a line, so an after line the command forged cannot stand alone as the pair.
  try {
    append(dataDir, conversationKey, { id, phase: "after", root: null, tree: null, head: null });
  } catch {}
  return false;
}

// Ids of calls with exactly one before and one after record of this repository, same tree and same HEAD.
export function unchangedShellCallIds(dataDir, conversationKey, gitRoot) {
  const byId = new Map();
  for (const record of readShellTreeRecords(dataDir, conversationKey)) {
    byId.set(record.id, [...(byId.get(record.id) ?? []), record]);
  }
  const unchanged = new Set();
  const usable = (record) => record.root === gitRoot && typeof record.tree === "string" && record.tree.length > 0 && typeof record.head === "string";
  for (const [id, rows] of byId) {
    const [before, after] = rows;
    if (rows.length === 2 && before.phase === "before" && after.phase === "after" && usable(before) && usable(after) &&
      before.tree === after.tree && before.head === after.head) {
      unchanged.add(id);
    }
  }
  return unchanged;
}
