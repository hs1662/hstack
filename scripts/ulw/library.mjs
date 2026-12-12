// ulw-dag 계층 2: 작업 흐름 보관함(저장·조회·삭제·키 회전·플레이스홀더 변수 치환)
import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { ensureDir, hasUnsafePathSymlink, isSymlink, readJsonSafe, resolveGitRootFast, writeJsonAtomic } from "../core/io.mjs";

const TEMPLATE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLACEHOLDER_RE = /\{\{([A-Za-z0-9_.-]+)\}\}/g;

export function assertValidTemplateName(name) {
  const s = String(name ?? "").trim();
  if (!TEMPLATE_NAME_RE.test(s) || s === "." || s === "..") {
    throw Object.assign(new Error(`유효하지 않은 작업 흐름 이름입니다: ${name}`), { code: "ERR_TEMPLATE_NAME" });
  }
  return s;
}

export function resolveLibraryDirs({ cwd = process.cwd(), env = process.env } = {}) {
  const dirs = [];
  const envList = String(env?.HSTACK_ULW_LIBRARY ?? "").trim();
  if (envList) {
    for (const p of envList.split(delimiter).map((x) => x.trim()).filter(Boolean)) dirs.push(resolve(p));
  }
  const repoRoot = resolveGitRootFast(cwd) || resolve(cwd);
  dirs.push(join(repoRoot, ".hstack", "ulw-library"));
  const home = resolve(env?.HOME?.trim() || homedir());
  dirs.push(join(home, ".hstack", "ulw-library"));
  return [...new Set(dirs)];
}

function targetDirForScope({ scope = "project", cwd = process.cwd(), env = process.env } = {}) {
  if (scope === "user") {
    const home = resolve(env?.HOME?.trim() || homedir());
    return join(home, ".hstack", "ulw-library");
  }
  if (scope === "env") {
    const first = String(env?.HSTACK_ULW_LIBRARY ?? "").split(delimiter).map((x) => x.trim()).find(Boolean);
    if (first) return resolve(first);
  }
  const repoRoot = resolveGitRootFast(cwd) || resolve(cwd);
  return join(repoRoot, ".hstack", "ulw-library");
}

function formatUtcStamp(dateObj = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const y = dateObj.getUTCFullYear();
  const m = pad(dateObj.getUTCMonth() + 1);
  const d = pad(dateObj.getUTCDate());
  const hh = pad(dateObj.getUTCHours());
  const mm = pad(dateObj.getUTCMinutes());
  const ss = pad(dateObj.getUTCSeconds());
  return { date: `${y}${m}${d}`, datetime: `${y}${m}${d}-${hh}${mm}${ss}` };
}

function substituteDeep(value, varMap, unboundSet) {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER_RE, (full, key) => {
      if (Object.hasOwn(varMap, key)) return String(varMap[key]);
      unboundSet.add(key);
      return full;
    });
  }
  if (Array.isArray(value)) return value.map((item) => substituteDeep(item, varMap, unboundSet));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteDeep(v, varMap, unboundSet);
    return out;
  }
  return value;
}

export function saveGraphTemplate({ name, definition, scope = "project", cwd = process.cwd(), env = process.env, overwrite = true } = {}) {
  const safeName = assertValidTemplateName(name);
  if (!definition || typeof definition !== "object" || !Array.isArray(definition.nodes) || !definition.nodes.length) {
    throw Object.assign(new Error("저장할 작업 흐름 정의에는 최소 1개 이상의 노드가 필요합니다."), { code: "ERR_TEMPLATE_INVALID" });
  }
  const dir = targetDirForScope({ scope, cwd, env });
  if (hasUnsafePathSymlink(dir)) throw Object.assign(new Error("심볼릭 링크 보관함 경로는 허용되지 않습니다."), { code: "ERR_SYMLINK_FORBIDDEN" });
  ensureDir(dir, 0o700);
  const filePath = join(dir, `${safeName}.json`);
  if (isSymlink(filePath)) throw Object.assign(new Error("심볼릭 링크 파일 덮어쓰기 금지"), { code: "ERR_SYMLINK_FORBIDDEN" });
  if (!overwrite && existsSync(filePath)) {
    throw Object.assign(new Error(`이미 존재하는 작업 흐름입니다: ${safeName}`), { code: "ERR_TEMPLATE_EXISTS" });
  }
  const record = {
    schemaVersion: 1,
    name: safeName,
    key: String(definition.key || safeName),
    goal: String(definition.goal || definition.name || safeName),
    savedAt: new Date().toISOString(),
    ...definition,
  };
  writeJsonAtomic(filePath, record, 0o600);
  return { ok: true, name: safeName, path: filePath, scope };
}

export function listGraphTemplates({ cwd = process.cwd(), env = process.env } = {}) {
  const dirs = resolveLibraryDirs({ cwd, env });
  const seen = new Set();
  const templates = [];
  for (const dir of dirs) {
    if (!existsSync(dir) || isSymlink(dir) || hasUnsafePathSymlink(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")) continue;
      const name = entry.name.slice(0, -5);
      if (!TEMPLATE_NAME_RE.test(name) || seen.has(name)) continue;
      const full = join(dir, entry.name);
      const parsed = readJsonSafe(full, null);
      if (!parsed || typeof parsed !== "object") continue;
      seen.add(name);
      templates.push({
        name,
        key: String(parsed.key || name),
        goal: String(parsed.goal || parsed.name || ""),
        nodeCount: Array.isArray(parsed.nodes) ? parsed.nodes.length : 0,
        savedAt: parsed.savedAt ?? null,
        path: full,
      });
    }
  }
  return { ok: true, templates: templates.sort((a, b) => a.name.localeCompare(b.name)) };
}

export function loadGraphTemplate({ name, vars = {}, suffix = undefined, cwd = process.cwd(), env = process.env, now = new Date(), strictVars = true } = {}) {
  const safeName = assertValidTemplateName(name);
  const dirs = resolveLibraryDirs({ cwd, env });
  let foundPath = null;
  for (const dir of dirs) {
    const candidate = join(dir, `${safeName}.json`);
    if (existsSync(candidate) && !isSymlink(candidate) && !hasUnsafePathSymlink(candidate)) {
      foundPath = candidate;
      break;
    }
  }
  if (!foundPath) {
    throw Object.assign(new Error(`저장된 작업 흐름을 찾을 수 없습니다: ${safeName}`), { code: "ERR_TEMPLATE_NOT_FOUND" });
  }
  const raw = readJsonSafe(foundPath, null);
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.nodes)) {
    throw Object.assign(new Error(`손상된 작업 흐름 파일입니다: ${foundPath}`), { code: "ERR_TEMPLATE_CORRUPT" });
  }
  const stamp = formatUtcStamp(now);
  const baseKey = String(raw.key || safeName);
  // 키 회전 규칙: suffix 미지정이면 UTC 타임스탬프 회전, ""이면 완전 멱등 재사용, 문자열이면 명시 접미사 결합
  const rotatedKey = suffix === ""
    ? baseKey
    : `${baseKey}-${typeof suffix === "string" ? suffix : stamp.datetime}`;
  const varMap = Object.create(null);
  varMap.key = rotatedKey;
  varMap.date = stamp.date;
  varMap.datetime = stamp.datetime;
  for (const [k, v] of Object.entries(vars ?? {})) {
    if (v !== undefined && v !== null) varMap[k] = String(v);
  }
  const unbound = new Set();
  const filled = substituteDeep({ ...raw, key: rotatedKey }, varMap, unbound);
  if (strictVars && unbound.size > 0) {
    throw Object.assign(
      new Error(`작업 흐름(${safeName})에 치환되지 않은 변수가 남아 있습니다: ${[...unbound].join(", ")}`),
      { code: "ERR_TEMPLATE_UNBOUND_VAR", unboundVars: [...unbound] },
    );
  }
  return {
    ok: true,
    name: safeName,
    sourcePath: foundPath,
    baseKey,
    rotatedKey,
    definition: filled,
  };
}

export function deleteGraphTemplate({ name, scope = "project", cwd = process.cwd(), env = process.env } = {}) {
  const safeName = assertValidTemplateName(name);
  const dir = targetDirForScope({ scope, cwd, env });
  const filePath = join(dir, `${safeName}.json`);
  if (!existsSync(filePath) || isSymlink(filePath)) return { ok: false, removed: false, name: safeName };
  rmSync(filePath, { force: true });
  return { ok: true, removed: true, name: safeName, path: filePath };
}
