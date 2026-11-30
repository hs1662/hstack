// hstack v1.0 DR-05 Persistent Adaptive Immune Memory (Workspace-Scoped Antigen Store).
// Uses homeostasis-guard pure math with atomic temp-rename + session lock persistence.
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { computeWorkspaceKey, withSessionLock } from "../governance/handoff-store.mjs";
import { resolvePluginDataDir } from "../hook-io.mjs";
import { createAntigenStore, queryImmuneBoost, recordAntigen } from "./homeostasis-guard.mjs";

export const ANTIGEN_SCHEMA_VERSION = 1;
export const MAX_ANTIGEN_ENTRIES = 512;
export const DEFAULT_ANTIGEN_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
export const ANTIGEN_ESCALATION_BOOST = 1.5;

export function normalizeRelPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  const slashified = rawPath.trim().replace(/\\/g, "/");
  if (!slashified) return null;
  if (slashified === "*") return "*";
  if (/^[A-Za-z]:/.test(slashified) || slashified.startsWith("/")) return null;
  const normalized = posix.normalize(slashified).replace(/^\.\//, "").replace(/\/$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  return normalized;
}

function normalizeSignature(rawSig) {
  if (typeof rawSig !== "string") return "";
  return rawSig.trim().slice(0, 160);
}

export function resolveAntigenStorePath({ cwd = "", gitRoot = "", dataDir = resolvePluginDataDir() } = {}) {
  const workspaceKey = computeWorkspaceKey(cwd, gitRoot);
  return join(dataDir, "antigens", `${workspaceKey}.json`);
}

function parseEntriesIntoStore(raw) {
  const store = createAntigenStore();
  if (!raw || typeof raw !== "object" || raw.schemaVersion !== ANTIGEN_SCHEMA_VERSION || !Array.isArray(raw.entries)) {
    return store;
  }
  for (const item of raw.entries) {
    if (!item || typeof item !== "object") continue;
    const signature = normalizeSignature(item.signature);
    if (!signature) continue;
    const path = normalizeRelPath(item.path);
    if (!path) continue;
    const key = `${path}::${signature}`;
    const count = Number.isInteger(item.count) && item.count >= 1 ? item.count : 1;
    const weight = Number.isFinite(item.weight) && item.weight > 0 ? Math.min(10, item.weight) : 1;
    const lastSeenMs = Number.isFinite(item.lastSeenMs) ? item.lastSeenMs : 0;
    store.entries.set(key, { key, signature, path, count, weight, lastSeenMs });
  }
  return store;
}

export function loadAntigenStore({ cwd = "", gitRoot = "", dataDir = resolvePluginDataDir() } = {}) {
  const filePath = resolveAntigenStorePath({ cwd, gitRoot, dataDir });
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    return parseEntriesIntoStore(raw);
  } catch {
    return createAntigenStore();
  }
}

function effectiveEntryStrength(entry, nowMs, halfLifeMs) {
  const elapsed = Math.max(0, nowMs - (entry.lastSeenMs ?? 0));
  const decay = halfLifeMs > 0 ? Math.exp((-Math.LN2 * elapsed) / halfLifeMs) : 1;
  return entry.weight * (1 + Math.log2(Math.max(1, entry.count))) * decay;
}

function pruneStore(store, nowMs, maxEntries = MAX_ANTIGEN_ENTRIES, halfLifeMs = DEFAULT_ANTIGEN_HALF_LIFE_MS) {
  if (store.entries.size <= maxEntries) return;
  const ranked = [...store.entries.values()].sort(
    (a, b) => effectiveEntryStrength(b, nowMs, halfLifeMs) - effectiveEntryStrength(a, nowMs, halfLifeMs),
  );
  store.entries.clear();
  for (const entry of ranked.slice(0, maxEntries)) {
    store.entries.set(entry.key, entry);
  }
}

function assertNotSymlinkIfExists(targetPath) {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refusing symlink antigen store path: ${targetPath}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

function writeStoreAtomic(filePath, store, nowMs) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  assertNotSymlinkIfExists(dir);
  assertNotSymlinkIfExists(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const payload = {
    schemaVersion: ANTIGEN_SCHEMA_VERSION,
    updatedAt: new Date(nowMs).toISOString(),
    maxEntries: MAX_ANTIGEN_ENTRIES,
    entries: [...store.entries.values()],
  };
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
    }
    throw err;
  }
}

export function recordPersistentAntigen({
  cwd = "",
  gitRoot = "",
  dataDir = resolvePluginDataDir(),
  signature,
  path = "*",
  severity = 1,
  nowMs = Date.now(),
  maxEntries = MAX_ANTIGEN_ENTRIES,
  halfLifeMs = DEFAULT_ANTIGEN_HALF_LIFE_MS,
} = {}) {
  const cleanSig = normalizeSignature(signature);
  if (!cleanSig || (!cwd && !gitRoot)) return null;
  const cleanPath = normalizeRelPath(path);
  if (!cleanPath) return null;
  const filePath = resolveAntigenStorePath({ cwd, gitRoot, dataDir });
  try {
    return withSessionLock(filePath, () => {
      const store = loadAntigenStore({ cwd, gitRoot, dataDir });
      const rec = recordAntigen(store, { signature: cleanSig, path: cleanPath, severity, nowMs });
      pruneStore(store, nowMs, maxEntries, halfLifeMs);
      writeStoreAtomic(filePath, store, nowMs);
      return rec;
    });
  } catch {
    // Fail-open on lock contention so hook 5s budget is never threatened.
    return null;
  }
}

export function queryPersistentImmuneBoost({
  cwd = "",
  gitRoot = "",
  dataDir = resolvePluginDataDir(),
  signature = "",
  path = "",
  paths = [],
  nowMs = Date.now(),
  halfLifeMs = DEFAULT_ANTIGEN_HALF_LIFE_MS,
} = {}) {
  if (!cwd && !gitRoot) {
    return { maxBoost: 0, totalBoost: 0, hits: 0, escalate: false, matchedPaths: [], matchedAntigens: [] };
  }
  const store = loadAntigenStore({ cwd, gitRoot, dataDir });
  if (store.entries.size === 0) {
    return { maxBoost: 0, totalBoost: 0, hits: 0, escalate: false, matchedPaths: [], matchedAntigens: [] };
  }

  const cleanSig = normalizeSignature(signature);
  const pathList = [];
  if (typeof path === "string" && path.trim().length > 0) {
    const norm = normalizeRelPath(path);
    if (norm) pathList.push(norm);
  }
  if (Array.isArray(paths)) {
    for (const p of paths) {
      if (typeof p === "string" && p.trim().length > 0) {
        const norm = normalizeRelPath(p);
        if (norm) pathList.push(norm);
      }
    }
  }
  const uniquePaths = [...new Set(pathList)];

  if (cleanSig && uniquePaths.length <= 1) {
    const targetPath = uniquePaths[0] ?? "*";
    const res = queryImmuneBoost(store, { signature: cleanSig, path: targetPath, nowMs, halfLifeMs });
    return {
      maxBoost: res.boost,
      totalBoost: res.boost,
      hits: res.hits,
      escalate: res.escalate,
      matchedPaths: res.boost > 0 && targetPath !== "*" ? [targetPath] : [],
      matchedAntigens: res.boost > 0 ? [{ path: targetPath, signature: cleanSig, boost: res.boost, hits: res.hits }] : [],
    };
  }

  const targetSet = new Set(uniquePaths);
  const boostByPath = new Map();
  const matchedAntigens = [];
  let totalBoost = 0;
  let maxBoost = 0;
  let hits = 0;

  for (const entry of store.entries.values()) {
    if (cleanSig && entry.signature !== cleanSig) continue;
    const pathMatches =
      targetSet.size === 0 ||
      entry.path === "*" ||
      targetSet.has(entry.path);
    if (!pathMatches) continue;
    const boost = effectiveEntryStrength(entry, nowMs, halfLifeMs);
    if (boost <= 1e-6) continue;
    totalBoost += boost;
    hits += entry.count;
    if (boost > maxBoost) maxBoost = boost;
    if (entry.path !== "*") {
      boostByPath.set(entry.path, (boostByPath.get(entry.path) ?? 0) + boost);
    }
    matchedAntigens.push({
      path: entry.path,
      signature: entry.signature,
      boost: Number(boost.toFixed(6)),
      hits: entry.count,
    });
  }

  const specificTotalBoost = [...boostByPath.values()].reduce((acc, v) => acc + v, 0);
  const maxPathBoost = boostByPath.size > 0 ? Math.max(...boostByPath.values()) : 0;
  const effectiveMax = boostByPath.size > 0 ? Math.max(maxBoost, maxPathBoost) : maxBoost;
  const matchedPaths = [...boostByPath.entries()]
    .filter(([, b]) => b >= ANTIGEN_ESCALATION_BOOST)
    .map(([p]) => p)
    .sort();
  // Wildcard "*" entries alone never escalate specific workspace paths.
  const canEscalate =
    targetSet.size === 0 || targetSet.has("*")
      ? effectiveMax >= ANTIGEN_ESCALATION_BOOST || totalBoost >= ANTIGEN_ESCALATION_BOOST
      : maxPathBoost >= ANTIGEN_ESCALATION_BOOST || specificTotalBoost >= ANTIGEN_ESCALATION_BOOST;

  return {
    maxBoost: Number(effectiveMax.toFixed(6)),
    totalBoost: Number(totalBoost.toFixed(6)),
    hits,
    escalate: canEscalate,
    matchedPaths,
    matchedAntigens: matchedAntigens.sort((a, b) => b.boost - a.boost).slice(0, 16),
  };
}
