// loop2 스코프 선정 및 Tree-Hash Epoch Seal(.hstack/seal.json)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { hasUnsafePathSymlink, isSymlink, openNoFollowRead, readJsonSafe, resolveGitRootFast, sha256, writeJsonAtomic } from "../core/io.mjs";
import { isExemptDocOrAssetPath } from "../governance/constants.mjs";

const CODE_EXTS = new Set([".mjs", ".js", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".go", ".rs", ".sh"]);
const IGNORE_DIRS = new Set([".git", "node_modules", "dist", "build", "coverage", ".next", ".venv", "__pycache__", ".cache"]);
const SELF_LOOP2_RE = /^scripts\/loop2\//;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.|_)(?:test|spec)\.[a-z0-9]+$/i;
const SEAL_REL = ".hstack/seal.json";
const IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["'](\.[^"']+)["']|import\s*\(\s*["'](\.[^"']+)["']\s*\)|require\s*\(\s*["'](\.[^"']+)["']\s*\)/g;

export const isTestFilePath = (rel) => TEST_FILE_RE.test(String(rel ?? "").replace(/\\/g, "/"));
export const sealFilePath = (repoRoot) => join(resolve(repoRoot), SEAL_REL);

export function hashFileSha256(absPath) {
  const buf = openNoFollowRead(absPath, 2 * 1024 * 1024);
  return buf !== null ? sha256(buf) : null;
}

export function collectAuditableFiles(repoRoot, { includeTests = false, allowSelfEdit = false } = {}) {
  const root = resolve(repoRoot), out = [];
  const walk = (abs, relPrefix) => {
    if (!existsSync(abs) || isSymlink(abs)) return;
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        walk(join(abs, e.name), relPrefix ? `${relPrefix}/${e.name}` : e.name);
        continue;
      }
      if (!e.isFile()) continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (rel === SEAL_REL || !CODE_EXTS.has(extname(e.name).toLowerCase()) || isExemptDocOrAssetPath(rel)) continue;
      if (!includeTests && isTestFilePath(rel)) continue;
      if (!allowSelfEdit && SELF_LOOP2_RE.test(rel)) continue;
      try { if (statSync(join(abs, e.name)).size <= 512 * 1024) out.push(rel); } catch {}
    }
  };
  walk(root, "");
  return out.sort();
}

function resolveRelImport(repoRoot, fromRel, spec) {
  const base = resolve(repoRoot, dirname(fromRel), spec), root = resolve(repoRoot);
  for (const c of [base, `${base}.mjs`, `${base}.js`, `${base}.ts`, `${base}.tsx`, join(base, "index.mjs"), join(base, "index.js")]) {
    if (existsSync(c) && !isSymlink(c)) {
      try {
        if (!statSync(c).isFile()) continue;
        const rel = c.slice(root.length + 1).replace(/\\/g, "/");
        if (c.startsWith(`${root}/`) || c.startsWith(`${root}\\`)) return rel;
      } catch {}
    }
  }
  return null;
}

export function buildImportAdjacency(repoRoot, files) {
  const root = resolve(repoRoot), fileSet = new Set(files), graph = new Map();
  for (const f of files) graph.set(f, new Set());
  for (const f of files) {
    let src = "";
    try { src = readFileSync(join(root, f), "utf8"); } catch { continue; }
    IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = IMPORT_RE.exec(src))) {
      const target = resolveRelImport(root, f, m[1] || m[2] || m[3]);
      if (target && target !== f && fileSet.has(target)) {
        graph.get(f).add(target);
        graph.get(target).add(f);
      }
    }
  }
  return graph;
}

export function resolveFastTargetTests(repoRoot, changedFiles = []) {
  const clean = [...new Set((Array.isArray(changedFiles) ? changedFiles : []).map((f) => String(f ?? "").trim().replace(/\\/g, "/")).filter((f) => f && !isExemptDocOrAssetPath(f)))];
  if (!repoRoot || !clean.length) return { complete: false, matchedTests: [], unmappedFiles: [], fallbackReason: "no_changed_files" };
  const allFiles = collectAuditableFiles(repoRoot, { includeTests: true, allowSelfEdit: true });
  const testFiles = allFiles.filter((f) => isTestFilePath(f) && !/(?:^|\/)tiers\.mjs$/.test(f));
  if (!testFiles.length) return { complete: false, matchedTests: [], unmappedFiles: clean, fallbackReason: "no_test_files" };
  const graph = buildImportAdjacency(repoRoot, allFiles);
  const matched = new Set(), unmapped = [];
  for (const f of clean) {
    if (isTestFilePath(f) && !/(?:^|\/)tiers\.mjs$/.test(f)) {
      if (existsSync(join(resolve(repoRoot), f))) matched.add(f);
      else unmapped.push(f);
      continue;
    }
    const direct = [...(graph.get(f) ?? [])].filter((n) => testFiles.includes(n));
    if (direct.length) { for (const t of direct) matched.add(t); continue; }
    const twoHop = new Set();
    for (const hop1 of (graph.get(f) ?? [])) {
      for (const hop2 of (graph.get(hop1) ?? [])) if (testFiles.includes(hop2)) twoHop.add(hop2);
    }
    if (twoHop.size) { for (const t of twoHop) matched.add(t); }
    else unmapped.push(f);
  }
  const matchedTests = [...matched].sort();
  return {
    complete: unmapped.length === 0 && matchedTests.length > 0,
    matchedTests,
    unmappedFiles: unmapped,
    fallbackReason: unmapped.length ? "unmapped_changed_files" : (matchedTests.length ? null : "no_matched_tests"),
  };
}

export function loadTreeSeal(repoRoot) {
  const p = sealFilePath(repoRoot);
  if (!existsSync(p) || isSymlink(p)) return { exists: false, files: {}, sealedAt: null, sealPath: p };
  const raw = readJsonSafe(p, null);
  if (!raw || typeof raw !== "object" || typeof raw.files !== "object") return { exists: false, files: {}, sealedAt: null, sealPath: p };
  return { exists: true, schemaVersion: Number(raw.schemaVersion) || 1, sealedAt: raw.sealedAt ?? null, files: raw.files, sealPath: p };
}

export function writeTreeSeal(repoRoot, { allowSelfEdit = true, verifyCmd = "", head = "", filesToUpdate = null } = {}) {
  const root = resolve(repoRoot), p = sealFilePath(root);
  if (hasUnsafePathSymlink(root) || isSymlink(p)) throw new Error("심볼릭 링크 봉인 경로 금지");
  let files = {};
  if (Array.isArray(filesToUpdate)) {
    const existing = loadTreeSeal(root);
    files = { ...(existing.files ?? {}) };
    for (const rel of filesToUpdate) {
      const cleanRel = String(rel ?? "").replace(/\\/g, "/");
      if (!cleanRel || cleanRel === SEAL_REL) continue;
      const h = hashFileSha256(join(root, cleanRel));
      if (h) files[cleanRel] = h;
    }
  } else {
    const existing = loadTreeSeal(root);
    if (!allowSelfEdit && existing.exists) {
      for (const [k, v] of Object.entries(existing.files)) {
        if (SELF_LOOP2_RE.test(k)) files[k] = v;
      }
    }
    const auditable = collectAuditableFiles(root, { includeTests: false, allowSelfEdit });
    for (const rel of auditable) {
      const h = hashFileSha256(join(root, rel));
      if (h) files[rel] = h;
    }
  }
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  const record = { schemaVersion: 1, sealedAt: new Date().toISOString(), head, verifyCmd, fileCount: Object.keys(sorted).length, files: sorted };
  writeJsonAtomic(p, record, 0o644);
  return { ok: true, sealPath: p, fileCount: record.fileCount, files: sorted };
}

export function selectNextScope({ repoRoot, allowSelfEdit = false, maxSliceFiles = 4 } = {}) {
  const root = resolve(repoRoot);
  const auditable = collectAuditableFiles(root, { includeTests: false, allowSelfEdit });
  const seal = loadTreeSeal(root);
  const stale = [], unaudited = [];
  for (const rel of auditable) {
    const curHash = hashFileSha256(join(root, rel));
    const sealedHash = seal.files[rel];
    if (!sealedHash) unaudited.push(rel);
    else if (sealedHash !== curHash) stale.push(rel);
  }
  const drifted = [...stale, ...unaudited];
  if (!drifted.length) {
    return {
      auditableCount: auditable.length,
      sealExists: seal.exists,
      staleCount: 0,
      unauditedCount: 0,
      allCoveredAndClean: true,
      driftedFiles: [],
      targetFiles: [],
    };
  }
  const cap = Math.max(1, Number(maxSliceFiles) || 4);
  const picked = [];
  const pickedSet = new Set();
  for (const f of drifted) {
    if (picked.length >= cap) break;
    picked.push(f);
    pickedSet.add(f);
  }
  if (picked.length < cap) {
    const graph = buildImportAdjacency(root, auditable);
    for (const f of [...picked]) {
      for (const neighbor of [...(graph.get(f) ?? [])].sort()) {
        if (picked.length >= cap) break;
        if (!pickedSet.has(neighbor)) {
          picked.push(neighbor);
          pickedSet.add(neighbor);
        }
      }
      if (picked.length >= cap) break;
    }
  }
  return {
    auditableCount: auditable.length,
    sealExists: seal.exists,
    staleCount: stale.length,
    unauditedCount: unaudited.length,
    allCoveredAndClean: false,
    driftedFiles: drifted,
    targetFiles: picked,
  };
}

const AUDIT_OR_BUG_HUNT_RE = /(?:코드\s*베이스|저장소|프로젝트|전체|전수|정밀|심층)\s*(?:점검|감사|검수|진단|리뷰|검사)|(?:버그|결함|취약점|오류|문제점?)\s*(?:찾|탐색|점검|감사|검사|있나|있는지|없나|없는지|남아)|(?:audit|inspect)\s+(?:the\s+)?(?:codebase|repo|repository)/i;
const EXPLICIT_FEATURE_WORK_RE = /(?:기능|옵션|플래그|모듈|함수|메서드|클래스|문서|스킬|훅|테스트)[을를]?\s*(?:새로\s*)?(?:추가|구현|작성|도입|생성|삭제|제거|변경|교체|리팩터링)|\b(?:add\s+a?\s*feature|implement|create|refactor|rename)\b/i;

export function isAuditOrBugHuntPrompt(prompt) {
  const text = typeof prompt === "string" ? prompt.trim() : "";
  if (!text) return false;
  if (!AUDIT_OR_BUG_HUNT_RE.test(text)) return false;
  if (EXPLICIT_FEATURE_WORK_RE.test(text) && !/(?:코드\s*베이스|저장소|전체|전수)\s*(?:점검|감사)/i.test(text)) return false;
  return true;
}

export function inspectTreeSealStatus(cwd) {
  const root = resolveGitRootFast(cwd);
  if (!root) return { sealed: false, repoRoot: null };
  const seal = loadTreeSeal(root);
  if (!seal.exists) return { sealed: false, repoRoot: root };
  const scope = selectNextScope({ repoRoot: root, allowSelfEdit: true, maxSliceFiles: 8 });
  return {
    sealed: true,
    repoRoot: root,
    sealedAt: seal.sealedAt,
    auditableCount: scope.auditableCount,
    staleCount: scope.staleCount,
    unauditedCount: scope.unauditedCount,
    allHashesMatch: scope.allCoveredAndClean,
    driftedFiles: scope.driftedFiles,
  };
}

export function buildH0Prompt({ targetFiles = [], verifyCmd = "", strictRedGreen = true } = {}) {
  return [
    "너는 초기 하네스(H0) 격리 워커다. 오직 사실 기반 재현 가능한 실질 결함만 최소 변경으로 수정하라.",
    `담당 파일: ${targetFiles.join(", ")}`,
    `검증 명령: ${verifyCmd || "node --test"}`,
    strictRedGreen ? "결함을 발견하면 실패 테스트를 먼저 추가하고 수정 후 검증을 통과하라." : "수정 후 검증을 통과하라.",
    "결함이 전혀 없으면 파일을 수정하지 말고 JSON으로 {\"status\":\"clean\",\"summary\":\"...\"}만 출력하라.",
  ].join("\n");
}
