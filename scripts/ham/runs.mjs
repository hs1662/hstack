// Append-only run log and plan lookup shared by the hooks (writers) and the completion gate (reader).
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const MAX_LINE_BYTES = 4096;

export const safeSegment = (value) => String(value).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "_";
export const planDir = (dataDir, conversationKey) => join(dataDir, "ham", "plans", safeSegment(conversationKey));
const runsPath = (dataDir, conversationKey) => join(dataDir, "ham", "runs", `${safeSegment(conversationKey)}.jsonl`);

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function readPlan(dataDir, conversationKey, turn) {
  return readJson(join(planDir(dataDir, conversationKey), `${turn}.json`));
}

// The hooks do not know the turn; the newest plan of the conversation is the one in force.
export function latestPlan(dataDir, conversationKey) {
  let turns;
  try {
    turns = readdirSync(planDir(dataDir, conversationKey)).map((name) => /^(\d+)\.json$/.exec(name)?.[1]).filter(Boolean).map(Number);
  } catch {
    return null;
  }
  return turns.length > 0 ? readPlan(dataDir, conversationKey, Math.max(...turns)) : null;
}

// One O_APPEND write per line, so concurrent hook processes never interleave inside a record.
export function appendRun(dataDir, conversationKey, record) {
  const line = `${JSON.stringify({ ...record, at: new Date().toISOString() })}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) throw new Error("run record exceeds 4096 bytes");
  mkdirSync(join(dataDir, "ham", "runs"), { recursive: true });
  appendFileSync(runsPath(dataDir, conversationKey), line, { encoding: "utf8", flag: "a" });
}

export function readRuns(dataDir, conversationKey) {
  let text;
  try {
    text = readFileSync(runsPath(dataDir, conversationKey), "utf8");
  } catch {
    return [];
  }
  const runs = [];
  for (const raw of text.split("\n")) {
    try {
      const record = JSON.parse(raw);
      if (record && typeof record.kind === "string") runs.push({ ...record, line: runs.length });
    } catch {}
  }
  return runs;
}

// The end pairs with the start of the same tool call; without an id it takes the newest open start.
export function recordOracleEnd(dataDir, conversationKey, { toolUseId = "", ok, tree = null }) {
  const runs = readRuns(dataDir, conversationKey);
  const ended = new Set(runs.filter((r) => r.kind === "oracle_end").map((r) => r.startLine));
  const open = runs.filter((r) => r.kind === "oracle_start" && !ended.has(r.line));
  const start = toolUseId ? open.findLast((r) => r.toolUseId === toolUseId) : open.at(-1);
  if (!start) return false;
  appendRun(dataDir, conversationKey, { kind: "oracle_end", planId: start.planId, oracleKeys: start.oracleKeys ?? (start.oracleKey ? [start.oracleKey] : []), startLine: start.line,
    byId: Boolean(toolUseId && start.toolUseId === toolUseId), ok: ok === true, tree: ok === true ? tree : null });
  return true;
}
