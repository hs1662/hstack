// ulw-dag 계층 2: Glob 곱 오토마타 배타 구역 검증, 저장소 바깥 옆자리 임시 작업방, 아티팩트 회수, 단일 직렬 합류 창구
import { cpSync, existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import {
  cleanGitEnv, computeWorkspaceKey, defaultDataDir, ensureDir, hasUnsafePathSymlink,
  isSymlink, runGit, runSubprocessAsync, sha256, withFileLock, writeFileAtomic, writeJsonAtomic,
} from "../core/io.mjs";
import { resolveFastTargetTests } from "../loop2/scope.mjs";

export const DEFAULT_PROTECTED_TEST_GLOBS = Object.freeze([
  ".hstack/rules/**",
  ".hstack/seal.json",
  "test/tiers.mjs",
  "tests/tiers.mjs",
]);

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export function assertSafeId(val, label = "id") {
  const s = String(val ?? "").trim();
  if (!SAFE_ID_RE.test(s) || s === "." || s === ".." || s.includes("..")) {
    throw Object.assign(new Error(`유효하지 않은 ${label}입니다: ${val}`), { code: "ERR_INVALID_ID" });
  }
  return s;
}

export function safeNodeDirSlug(nodeId, suffix = "") {
  const clean = String(nodeId ?? "node").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 32) || "node";
  const h = sha256(String(nodeId ?? "")).slice(0, 8);
  return suffix ? `${clean}-${h}-${suffix}` : `${clean}-${h}`;
}

function cleanGitArgs(extra = []) {
  return [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "core.quotePath=false",
    "-c", "core.autocrlf=false",
    "-c", "core.fsync=committed",
    "-c", "gc.auto=0",
    "-c", "maintenance.auto=false",
    ...extra,
  ];
}

export async function runGitIsolated(cwd, args, { env = process.env, timeout = 30_000, input = "", keepGlobalConfig = false } = {}) {
  const childEnv = cleanGitEnv(env);
  childEnv.GIT_OPTIONAL_LOCKS = "0";
  childEnv.GIT_TERMINAL_PROMPT = "0";
  childEnv.GIT_CONFIG_NOSYSTEM = "1";
  childEnv.LC_ALL = "C";
  if (!keepGlobalConfig) childEnv.GIT_CONFIG_GLOBAL = "/dev/null";
  const res = await runSubprocessAsync("git", cleanGitArgs(args), { cwd: resolve(cwd), env: childEnv, timeout, input, maxBuffer: 8 * 1024 * 1024 });
  return {
    ok: !res.error && !res.signal && res.status === 0,
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error ?? null,
  };
}

export function normalizeScopePattern(raw) {
  const s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!s) return "";
  if (s.startsWith("/") || /(?:^|\/)\.\.(?:\/|$)/.test(s) || /[\0\r\n]/.test(s)) {
    throw Object.assign(new Error(`허용되지 않는 쓰기 범위 패턴입니다: ${raw}`), { code: "ERR_SCOPE_PATTERN" });
  }
  if (s === ".") return "**";
  if (s.endsWith("/")) return `${s.slice(0, -1)}/**`;
  return s;
}

// --- Glob NFA + 곱 오토마타(Product Automaton) BFS 최단 반례 경로 탐지기 ---
function tokenizeGlob(pattern) {
  const norm = normalizeScopePattern(pattern);
  const tokens = [];
  let i = 0;
  while (i < norm.length) {
    if (norm[i] === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        tokens.push({ kind: "globstar_dir" });
        i += 3;
      } else {
        tokens.push({ kind: "globstar" });
        i += 2;
      }
    } else if (norm[i] === "*") {
      tokens.push({ kind: "star" });
      i += 1;
    } else if (norm[i] === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
    } else {
      tokens.push({ kind: "lit", ch: norm[i] });
      i += 1;
    }
  }
  return tokens;
}

function buildGlobNfa(pattern) {
  const tokens = tokenizeGlob(pattern);
  // 단순 디렉터리 접두사(확장자·글롭 없는 리터럴)는 자기 자신 + 하위 전체("dir/**")를 함께 허용할지:
  // 리터럴 파일명(점 포함)은 정확 일치, 슬래시로 끝나지 않은 디렉터리명처럼 보이면 파일 일치 및 하위 경로 둘 다 매치 가능
  const states = [{ eps: [], trans: [] }];
  const addState = () => { states.push({ eps: [], trans: [] }); return states.length - 1; };
  let cur = 0;
  for (const tok of tokens) {
    if (tok.kind === "lit") {
      const next = addState();
      states[cur].trans.push({ kind: "ch", ch: tok.ch, to: next });
      cur = next;
    } else if (tok.kind === "qmark") {
      const next = addState();
      states[cur].trans.push({ kind: "non_slash", to: next });
      cur = next;
    } else if (tok.kind === "star") {
      states[cur].trans.push({ kind: "non_slash", to: cur });
    } else if (tok.kind === "globstar") {
      states[cur].trans.push({ kind: "any", to: cur });
    } else if (tok.kind === "globstar_dir") {
      // 0개 이상의 "<seg>/" 소비
      const seg = addState();
      const after = addState();
      states[cur].eps.push(after);
      states[cur].trans.push({ kind: "non_slash", to: seg });
      states[seg].trans.push({ kind: "non_slash", to: seg });
      states[seg].trans.push({ kind: "ch", ch: "/", to: cur });
      cur = after;
    }
  }
  const accept = cur;
  const literals = new Set();
  for (const tok of tokens) if (tok.kind === "lit" && tok.ch !== "/") literals.add(tok.ch);
  return { states, start: 0, accept, literals };
}

function epsClosure(nfa, stateSet) {
  const out = new Set(stateSet);
  const stack = [...stateSet];
  while (stack.length) {
    const s = stack.pop();
    for (const nxt of nfa.states[s].eps) {
      if (!out.has(nxt)) { out.add(nxt); stack.push(nxt); }
    }
  }
  return out;
}

function stepNfa(nfa, stateSet, ch) {
  const next = new Set();
  for (const s of stateSet) {
    for (const t of nfa.states[s].trans) {
      if (t.kind === "any" || (t.kind === "non_slash" && ch !== "/") || (t.kind === "ch" && t.ch === ch)) {
        next.add(t.to);
      }
    }
  }
  return epsClosure(nfa, next);
}

export function matchGlob(pattern, relPath) {
  const p = String(relPath ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p) return false;
  const norm = normalizeScopePattern(pattern);
  if (!norm) return false;
  if (norm === "**") return true;
  // 리터럴 디렉터리 접두사 호환(예: "src/auth"는 "src/auth" 또는 "src/auth/a.mjs" 모두 포함)
  if (!/[*?]/.test(norm) && (p === norm || p.startsWith(`${norm}/`))) return true;
  const nfa = buildGlobNfa(norm);
  let cur = epsClosure(nfa, [nfa.start]);
  for (let i = 0; i < p.length; i++) {
    cur = stepNfa(nfa, cur, p[i]);
    if (!cur.size) return false;
  }
  return cur.has(nfa.accept);
}

export function matchAnyGlob(patterns = [], relPath = "") {
  for (const pat of patterns) {
    if (pat && matchGlob(pat, relPath)) return true;
  }
  return false;
}

function expandDirScopeForIntersection(raw) {
  const norm = normalizeScopePattern(raw);
  if (!norm) return [];
  if (!/[*?]/.test(norm)) {
    return [norm, `${norm}/**`];
  }
  return [norm];
}

export function intersectGlobPatterns(patA, patB) {
  const exA = expandDirScopeForIntersection(patA);
  const exB = expandDirScopeForIntersection(patB);
  for (const a of exA) {
    for (const b of exB) {
      const w = intersectTwoCanonicalGlobs(a, b);
      if (w !== null) return w;
    }
  }
  return null;
}

function intersectTwoCanonicalGlobs(patA, patB) {
  const nfaA = buildGlobNfa(patA);
  const nfaB = buildGlobNfa(patB);
  // 유한 알파벳: 두 패턴의 리터럴 문자 + '/' + 기타 대표 문자 'a'
  const alphabetSet = new Set(["/", ...nfaA.literals, ...nfaB.literals]);
  let rep = "a";
  for (const cand of ["a", "x", "f", "0", "_"]) {
    if (!alphabetSet.has(cand)) { rep = cand; break; }
  }
  alphabetSet.add(rep);
  const alphabet = [...alphabetSet];

  const startA = epsClosure(nfaA, [nfaA.start]);
  const startB = epsClosure(nfaB, [nfaB.start]);
  const keyOf = (sa, sb, slashOk) => `${[...sa].sort((x, y) => x - y).join(",")}|${[...sb].sort((x, y) => x - y).join(",")}|${slashOk ? 1 : 0}`;
  const startKey = keyOf(startA, startB, false);

  const visited = new Set([startKey]);
  const queue = [{ sa: startA, sb: startB, path: "", prevSlash: true }];
  let head = 0;
  const MAX_VISITED = 6000;

  while (head < queue.length && visited.size <= MAX_VISITED) {
    const cur = queue[head++];
    if (cur.path.length > 0 && !cur.prevSlash && cur.sa.has(nfaA.accept) && cur.sb.has(nfaB.accept)) {
      return cur.path;
    }
    if (cur.path.length >= 96) continue;
    for (const ch of alphabet) {
      if (ch === "/" && cur.prevSlash) continue; // 선두 '/' 및 '//' 방지
      const nsa = stepNfa(nfaA, cur.sa, ch);
      if (!nsa.size) continue;
      const nsb = stepNfa(nfaB, cur.sb, ch);
      if (!nsb.size) continue;
      const nxtPath = cur.path + ch;
      const nxtSlash = ch === "/";
      if (!nxtSlash && nsa.has(nfaA.accept) && nsb.has(nfaB.accept)) {
        return nxtPath;
      }
      const k = keyOf(nsa, nsb, nxtSlash);
      if (!visited.has(k)) {
        visited.add(k);
        queue.push({ sa: nsa, sb: nsb, path: nxtPath, prevSlash: nxtSlash });
      }
    }
  }
  if (visited.size > MAX_VISITED) {
    return `${patA.replace(/[*?]+/g, "x")}::limit_overlap`;
  }
  return null;
}

function computeReachability(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const reach = new Map(nodes.map((n) => [n.id, new Set()]));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const n of nodes) {
    for (const dep of n.dependsOn ?? []) {
      if (byId.has(dep)) adj.get(dep).push(n.id);
    }
  }
  for (const n of nodes) {
    const visited = reach.get(n.id);
    const stack = [...(adj.get(n.id) ?? [])];
    while (stack.length) {
      const v = stack.pop();
      if (visited.has(v)) continue;
      visited.add(v);
      for (const nxt of adj.get(v) ?? []) stack.push(nxt);
    }
  }
  return reach;
}

export function validateExclusiveWriteScopes(nodes = [], { protectedTests = DEFAULT_PROTECTED_TEST_GLOBS } = {}) {
  const overlaps = [];
  const protectedViolations = [];
  const reach = computeReachability(nodes);

  // 1. 기본 보호 점검 파일 수정 차단 검사
  for (const n of nodes) {
    const scope = Array.isArray(n.writeScope) ? n.writeScope.filter(Boolean) : [];
    if (!scope.length || n.allowTestMutation === true) continue;
    for (const pat of scope) {
      for (const prot of protectedTests ?? []) {
        const witness = intersectGlobPatterns(pat, prot);
        if (witness !== null) {
          protectedViolations.push({ nodeId: n.id, pattern: pat, protectedPattern: prot, witnessPath: witness });
        }
      }
    }
  }

  // 2. 동시 실행 가능(선후 관계 없음) 쓰기 노드 쌍의 곱 오토마타 교집합 검사
  const writeNodes = nodes.filter((n) => Array.isArray(n.writeScope) && n.writeScope.length > 0);
  for (let i = 0; i < writeNodes.length; i++) {
    for (let j = i + 1; j < writeNodes.length; j++) {
      const u = writeNodes[i];
      const v = writeNodes[j];
      const ordered = reach.get(u.id)?.has(v.id) || reach.get(v.id)?.has(u.id);
      if (ordered) continue;
      for (const pu of u.writeScope) {
        for (const pv of v.writeScope) {
          const witness = intersectGlobPatterns(pu, pv);
          if (witness !== null) {
            overlaps.push({ nodeA: u.id, nodeB: v.id, patternA: pu, patternB: pv, witnessPath: witness });
          }
        }
      }
    }
  }

  return {
    ok: overlaps.length === 0 && protectedViolations.length === 0,
    overlaps,
    protectedViolations,
  };
}

// --- 저장소 바깥 옆자리 독립 임시 작업방 생성·정리·아티팩트 회수 ---
export function siblingWorktreePath(repoRoot, runId, nodeId, attempt = 1) {
  const absRepo = resolve(repoRoot);
  const safeRun = assertSafeId(runId, "runId");
  const safeNode = safeNodeDirSlug(nodeId, `a${attempt}`);
  const siblingRoot = resolve(absRepo, "..", `${basename(absRepo)}.hstack-wt`);
  if (siblingRoot === absRepo || siblingRoot.startsWith(`${absRepo}/`)) {
    throw Object.assign(new Error("임시 작업방은 저장소 내부에 생성할 수 없습니다."), { code: "ERR_WORKTREE_INSIDE_REPO" });
  }
  return {
    siblingRoot,
    runDir: join(siblingRoot, safeRun),
    worktreePath: join(siblingRoot, safeRun, safeNode),
    safeNode,
  };
}

export async function provisionSiblingWorktree({ repoRoot, runId, nodeId, baseSha, attempt = 1, dataDir = defaultDataDir(), env = process.env } = {}) {
  const absRepo = resolve(repoRoot);
  if (hasUnsafePathSymlink(absRepo)) throw Object.assign(new Error("심볼릭 링크 저장소 경로 금지"), { code: "ERR_SYMLINK_FORBIDDEN" });
  const { runDir, worktreePath, safeNode } = siblingWorktreePath(absRepo, runId, nodeId, attempt);
  ensureDir(runDir, 0o700);
  if (existsSync(worktreePath)) {
    await runGitIsolated(absRepo, ["worktree", "unlock", worktreePath], { env });
    await runGitIsolated(absRepo, ["worktree", "remove", "--force", worktreePath], { env });
    rmSync(worktreePath, { recursive: true, force: true });
  }
  const reason = `hstack-ulw:${runId}/${safeNode}`;
  const add = await runGitIsolated(absRepo, ["worktree", "add", "--detach", "--lock", "--reason", reason, worktreePath, baseSha], { env });
  if (!add.ok) {
    throw Object.assign(new Error(`외부 임시 작업방 생성 실패: ${add.stderr || add.stdout}`), { code: "ERR_WORKTREE_CREATE" });
  }
  const wsKey = computeWorkspaceKey(absRepo);
  const tmpDir = ensureDir(join(resolve(dataDir), "ulw", wsKey, "runs", runId, "tmp", safeNode), 0o700);
  return { worktreePath, baseSha, lockReason: reason, tmpDir, safeNode };
}

export function archiveWorktreeArtifacts({
  repoRoot,
  runId,
  nodeId,
  worktreePath,
  archiveDir = null,
  extraArtifacts = {},
  dataDir = defaultDataDir(),
} = {}) {
  const safeRun = assertSafeId(runId, "runId");
  const wsKey = computeWorkspaceKey(resolve(repoRoot));
  const destDir = archiveDir
    ? resolve(archiveDir)
    : join(resolve(dataDir), "ulw", wsKey, "runs", safeRun, "nodes", safeNodeDirSlug(nodeId));
  ensureDir(destDir, 0o700);
  const archivedFiles = [];

  if (worktreePath && existsSync(worktreePath) && !isSymlink(worktreePath)) {
    const candidates = [".ulw-handoff.md", ".ulw-summary.json", ".hstack/ulw-handoff.md"];
    for (const rel of candidates) {
      const src = join(worktreePath, rel);
      if (existsSync(src) && !isSymlink(src)) {
        try {
          if (statSync(src).isFile()) {
            const dst = join(destDir, basename(rel));
            cpSync(src, dst, { force: true, verbatimSymlinks: true });
            archivedFiles.push(dst);
          }
        } catch {}
      }
    }
  }
  for (const [name, content] of Object.entries(extraArtifacts ?? {})) {
    if (!name || content === undefined) continue;
    const safeName = basename(name);
    const dst = join(destDir, safeName);
    if (typeof content === "string") writeFileAtomic(dst, content, 0o600);
    else writeJsonAtomic(dst, content, 0o600);
    archivedFiles.push(dst);
  }
  return { ok: true, archiveDir: destDir, archivedFiles };
}

export async function cleanupSiblingWorktree({ repoRoot, runId, nodeId, worktreePath, archiveDir = null, extraArtifacts = {}, dataDir = defaultDataDir(), env = process.env } = {}) {
  // 작업방 정리 직전 반드시 모든 실행 기록과 요약을 중앙 보관 폴더로 먼저 회수
  const archived = archiveWorktreeArtifacts({ repoRoot, runId, nodeId, worktreePath, archiveDir, extraArtifacts, dataDir });
  if (worktreePath && existsSync(worktreePath)) {
    await runGitIsolated(repoRoot, ["worktree", "unlock", worktreePath], { env });
    await runGitIsolated(repoRoot, ["worktree", "remove", "--force", worktreePath], { env });
    rmSync(worktreePath, { recursive: true, force: true });
  }
  await runGitIsolated(repoRoot, ["worktree", "prune"], { env });
  return { ok: true, archived };
}

function parseNulList(raw) {
  return String(raw ?? "").split("\0").filter(Boolean);
}

export async function inspectAndScrubWorktreeScope({
  worktreePath,
  baseSha,
  writeScope = [],
  protectedTests = DEFAULT_PROTECTED_TEST_GLOBS,
  allowTestMutation = false,
  discardOutOfScope = true,
  env = process.env,
} = {}) {
  const absWt = resolve(worktreePath);
  const diffTracked = await runGitIsolated(absWt, ["diff", "--name-only", "-z", baseSha], { env });
  const untracked = await runGitIsolated(absWt, ["ls-files", "-z", "--others", "--exclude-standard"], { env });
  const allChanged = [...new Set([...parseNulList(diffTracked.stdout), ...parseNulList(untracked.stdout)])]
    .filter((p) => p !== ".harness" && !p.startsWith(".harness/") && !p.startsWith(".ulw-"));

  const inScope = [];
  const outOfScope = [];
  const protectedTouched = [];
  const unsafeEntries = [];

  for (const rel of allChanged) {
    const abs = join(absWt, rel);
    if (existsSync(abs)) {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1) || rel.split("/").includes(".git")) {
        unsafeEntries.push(rel);
        continue;
      }
    }
    if (!allowTestMutation && matchAnyGlob(protectedTests, rel)) {
      protectedTouched.push(rel);
    }
    if (writeScope.length > 0 && !matchAnyGlob(writeScope, rel)) {
      outOfScope.push(rel);
    } else {
      inScope.push(rel);
    }
  }

  const discarded = [];
  if (discardOutOfScope && (outOfScope.length > 0 || unsafeEntries.length > 0)) {
    const toDiscard = [...new Set([...outOfScope, ...unsafeEntries])];
    const untrackedSet = new Set(parseNulList(untracked.stdout));
    for (const rel of toDiscard) {
      if (untrackedSet.has(rel)) {
        rmSync(join(absWt, rel), { recursive: true, force: true });
      } else {
        await runGitIsolated(absWt, ["checkout", baseSha, "--", rel], { env });
      }
      discarded.push(rel);
    }
  }

  return {
    allChanged,
    inScope,
    outOfScope,
    protectedTouched,
    unsafeEntries,
    discarded,
    hasScopeViolation: outOfScope.length > 0 || unsafeEntries.length > 0,
    hasProtectedViolation: protectedTouched.length > 0,
  };
}

export async function sealWorktreeToCommit({ repoRoot, worktreePath, baseSha, runId, nodeId, tmpDir, env = process.env } = {}) {
  const absWt = resolve(worktreePath);
  const absRepo = resolve(repoRoot);
  const idxPath = join(ensureDir(resolve(tmpDir), 0o700), `seal-${Date.now().toString(36)}.index`);
  const idxEnv = { ...env, GIT_INDEX_FILE: idxPath };
  try {
    const rt = await runGitIsolated(absWt, ["read-tree", baseSha], { env: idxEnv });
    if (!rt.ok) throw Object.assign(new Error(`read-tree 실패: ${rt.stderr}`), { code: "ERR_SEAL_READ_TREE" });
    const untracked = parseNulList((await runGitIsolated(absWt, ["ls-files", "-z", "--others", "--exclude-standard"], { env })).stdout)
      .filter((p) => !p.startsWith(".hstack/") && !p.startsWith(".harness/") && !p.startsWith(".ulw-"));
    const trackedMod = parseNulList((await runGitIsolated(absWt, ["diff", "--name-only", "-z", baseSha], { env })).stdout)
      .filter((p) => !p.startsWith(".hstack/") && !p.startsWith(".harness/") && !p.startsWith(".ulw-"));
    const touched = [...new Set([...trackedMod, ...untracked])];
    const indexInfoLines = [];
    const removed = [];
    for (const rel of touched) {
      const abs = join(absWt, rel);
      if (!existsSync(abs)) {
        removed.push(rel);
        continue;
      }
      const st = lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) {
        throw Object.assign(new Error(`허용되지 않는 엔트리 봉인 거부: ${rel}`), { code: "ERR_SCOPE_VIOLATION" });
      }
      const mode = (st.mode & 0o111) ? "100755" : "100644";
      const ho = await runGitIsolated(absWt, ["hash-object", "-w", "--no-filters", abs], { env: idxEnv });
      if (!ho.ok) throw Object.assign(new Error(`hash-object 실패(${rel}): ${ho.stderr}`), { code: "ERR_SEAL_HASH" });
      indexInfoLines.push(`${mode} ${ho.stdout.trim()}\t${rel}\0`);
    }
    if (indexInfoLines.length) {
      const ui = await runGitIsolated(absWt, ["update-index", "-z", "--index-info"], { env: idxEnv, input: indexInfoLines.join("") });
      if (!ui.ok) throw Object.assign(new Error(`update-index 실패: ${ui.stderr}`), { code: "ERR_SEAL_INDEX" });
    }
    if (removed.length) {
      const rm = await runGitIsolated(absWt, ["update-index", "-z", "--force-remove", "--stdin"], { env: idxEnv, input: `${removed.join("\0")}\0` });
      if (!rm.ok) throw Object.assign(new Error(`update-index remove 실패: ${rm.stderr}`), { code: "ERR_SEAL_REMOVE" });
    }
    const wt = await runGitIsolated(absWt, ["write-tree"], { env: idxEnv });
    if (!wt.ok) throw Object.assign(new Error(`write-tree 실패: ${wt.stderr}`), { code: "ERR_SEAL_TREE" });
    const treeOid = wt.stdout.trim();
    const commitEnv = {
      ...env,
      GIT_AUTHOR_NAME: "hstack-ulw",
      GIT_AUTHOR_EMAIL: "hstack-ulw@local",
      GIT_COMMITTER_NAME: "hstack-ulw",
      GIT_COMMITTER_EMAIL: "hstack-ulw@local",
    };
    const ct = await runGitIsolated(absRepo, ["commit-tree", treeOid, "-p", baseSha, "-m", `hstack-ulw seal ${runId}/${nodeId}`], { env: commitEnv });
    if (!ct.ok) throw Object.assign(new Error(`commit-tree 실패: ${ct.stderr}`), { code: "ERR_SEAL_COMMIT" });
    const commitOid = ct.stdout.trim();
    const nodeKey = sha256(String(nodeId)).slice(0, 16);
    const pinRef = `refs/hstack-ulw/${runId}/nodes/${nodeKey}`;
    const ur = await runGitIsolated(absRepo, ["update-ref", pinRef, commitOid], { env });
    if (!ur.ok) throw Object.assign(new Error(`pin update-ref 실패: ${ur.stderr}`), { code: "ERR_SEAL_REF" });
    return { ok: true, treeOid, commitOid, pinRef, changedFiles: touched };
  } finally {
    try { rmSync(idxPath, { force: true }); } catch {}
  }
}

function parseMergeTreeOutput(res) {
  const raw = String(res.stdout ?? "");
  const nulIdx = raw.indexOf("\0");
  const headOid = (nulIdx >= 0 ? raw.slice(0, nulIdx) : raw.trim()).trim();
  const validOid = /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(headOid);
  if (res.status === 0 && validOid) {
    return { kind: "clean", treeOid: headOid, conflicts: [], messages: "" };
  }
  if (res.status === 1 && validOid) {
    const rest = raw.slice(nulIdx + 1);
    const parts = rest.split("\0");
    const conflicts = [];
    let msgStart = parts.length;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === "") { msgStart = i + 1; break; }
      conflicts.push(parts[i]);
    }
    const messages = parts.slice(msgStart).join("\n").trim();
    return { kind: "conflict", treeOid: headOid, conflicts: [...new Set(conflicts)], messages };
  }
  return { kind: "error", treeOid: null, conflicts: [], messages: res.stderr || raw };
}

// --- 단일 직렬 합류 창구 (SingleMergeQueue) ---
export class SingleMergeQueue {
  constructor({ repoRoot, runId, baseSha, dataDir = defaultDataDir(), integrationVerifyCmd = "", env = process.env } = {}) {
    this.repoRoot = resolve(repoRoot);
    this.runId = runId;
    this.baseSha = baseSha;
    this.acceptedTip = baseSha;
    this.integrationRef = `refs/hstack-ulw/${runId}/accepted`;
    this.dataDir = resolve(dataDir);
    this.integrationVerifyCmd = integrationVerifyCmd;
    this.env = env;
    this.wsKey = computeWorkspaceKey(this.repoRoot);
    this.lockPath = join(this.dataDir, "ulw", this.wsKey, "runs", runId, ".merge-actor.lock");
    this.tail = Promise.resolve();
    this.mergeHistory = [];
  }

  async initializeRef() {
    const ur = await runGitIsolated(this.repoRoot, ["update-ref", this.integrationRef, this.baseSha], { env: this.env });
    if (!ur.ok) throw Object.assign(new Error(`통합 ref 초기화 실패: ${ur.stderr}`), { code: "ERR_MERGE_INIT" });
    return this.acceptedTip;
  }

  enqueue(fn) {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => {});
    return next;
  }

  async integrateNode({ nodeId, nodeBaseSha, nodeCommit, changedFiles = [], verifyCmd = "" }) {
    return this.enqueue(async () => {
      const oldTip = this.acceptedTip;
      // 1. 인메모리 merge-tree 미리보기 (사용자 메인 작업 폴더 무변이)
      const mtRes = await runGitIsolated(
        this.repoRoot,
        ["merge-tree", "--write-tree", "-z", "--name-only", `--merge-base=${nodeBaseSha}`, oldTip, nodeCommit],
        { env: this.env },
      );
      const parsed = parseMergeTreeOutput(mtRes);
      if (parsed.kind === "conflict") {
        const isModifyDelete = /modify\/delete/i.test(parsed.messages);
        return {
          ok: false,
          code: "ERR_MERGE_CONFLICT",
          conflictType: isModifyDelete ? "modify_delete" : "content",
          conflicts: parsed.conflicts,
          messages: parsed.messages,
        };
      }
      if (parsed.kind !== "clean" || !parsed.treeOid) {
        return { ok: false, code: "ERR_GIT_MERGE_FAILED", error: parsed.messages || "merge-tree 실패" };
      }

      // 2. 후보 커밋 생성(2부모 병합 보존 사슬)
      const commitEnv = {
        ...this.env,
        GIT_AUTHOR_NAME: "hstack-ulw-merger",
        GIT_AUTHOR_EMAIL: "hstack-ulw@local",
        GIT_COMMITTER_NAME: "hstack-ulw-merger",
        GIT_COMMITTER_EMAIL: "hstack-ulw@local",
      };
      const parents = oldTip === nodeCommit ? ["-p", oldTip] : ["-p", oldTip, "-p", nodeCommit];
      const ct = await runGitIsolated(
        this.repoRoot,
        ["commit-tree", parsed.treeOid, ...parents, "-m", `hstack-ulw integrate ${this.runId}/${nodeId}`],
        { env: commitEnv },
      );
      if (!ct.ok) return { ok: false, code: "ERR_MERGE_COMMIT", error: ct.stderr };
      const candidateCommit = ct.stdout.trim();

      // 3. Layer 2 빌드·영향 점검 (후보 전용 임시 작업방에서 실제 실행)
      const effectiveCmd = String(verifyCmd || this.integrationVerifyCmd || "").trim();
      let integrationCheckPassed = true;
      let integrationCheckOutput = "";
      if (effectiveCmd) {
        const candWt = siblingWorktreePath(this.repoRoot, this.runId, `cand-${nodeId}`, this.mergeHistory.length + 1).worktreePath;
        ensureDir(dirname(candWt), 0o700);
        const addCand = await runGitIsolated(this.repoRoot, ["worktree", "add", "--detach", candWt, candidateCommit], { env: this.env });
        if (!addCand.ok) return { ok: false, code: "ERR_CANDIDATE_WORKTREE", error: addCand.stderr };
        try {
          // 변경 영향 테스트가 좁혀지면 우선 확인하되 전체 지정 명령을 실행
          const targetTests = resolveFastTargetTests(candWt, changedFiles);
          const checkEnv = cleanGitEnv(this.env);
          delete checkEnv.NODE_TEST_CONTEXT;
          const runCmd = await runSubprocessAsync("sh", ["-c", effectiveCmd], { cwd: candWt, env: checkEnv, timeout: 120_000 });
          integrationCheckPassed = !runCmd.error && !runCmd.signal && runCmd.status === 0;
          integrationCheckOutput = (runCmd.stderr || runCmd.stdout || "").slice(0, 800);
          if (!integrationCheckPassed) {
            return {
              ok: false,
              code: "ERR_INTEGRATION_GATE_FAILED",
              candidateCommit,
              matchedImpactTests: targetTests.matchedTests,
              error: integrationCheckOutput || `통합 빌드·영향 점검 실패(exit=${runCmd.status})`,
            };
          }
        } finally {
          await runGitIsolated(this.repoRoot, ["worktree", "remove", "--force", candWt], { env: this.env });
          try { rmSync(candWt, { recursive: true, force: true }); } catch {}
        }
      }

      // 4. 단일 직렬 락 내부에서 CAS로 통합 ref 원자 전진
      const ur = withFileLock(this.lockPath, () => runGit(
        this.repoRoot,
        cleanGitArgs(["update-ref", "--create-reflog", "-m", `ulw merge ${nodeId}`, this.integrationRef, candidateCommit, oldTip]),
        { env: { ...cleanGitEnv(this.env), GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" }, timeout: 10_000 },
      ), { timeoutMs: 5000 });
      if (!ur.ok) {
        return { ok: false, code: "ERR_INTEGRATION_DIVERGED", error: ur.stderr };
      }
      this.acceptedTip = candidateCommit;
      this.mergeHistory.push({ nodeId, oldTip, candidateCommit, treeOid: parsed.treeOid, changedFiles, integrationCheckPassed });
      return { ok: true, oldTip, acceptedTip: candidateCommit, treeOid: parsed.treeOid };
    });
  }

  async landToWorkspace({ mode = "ff-only", branchName = "" } = {}) {
    if (this.acceptedTip === this.baseSha) {
      return { ok: true, landed: false, reason: "no_changes_to_land", acceptedTip: this.acceptedTip };
    }
    if (mode === "branch") {
      const targetBranch = branchName || `hstack-ulw/${this.runId}`;
      if (!SAFE_BRANCH_RE.test(targetBranch) || targetBranch.includes("..") || targetBranch.startsWith("-")) {
        return { ok: false, landed: false, code: "ERR_INVALID_BRANCH", error: `유효하지 않은 브랜치 이름입니다: ${targetBranch}` };
      }
      const br = await runGitIsolated(this.repoRoot, ["branch", "-f", "--", targetBranch, this.acceptedTip], { env: this.env });
      return { ok: br.ok, landed: br.ok, mode: "branch", branch: targetBranch, acceptedTip: this.acceptedTip, error: br.ok ? null : br.stderr };
    }
    // 기본 ff-only 착륙 전 깨끗한 작업 트리 확인(.hstack/.harness 런타임 경로는 제외)
    const st = await runGitIsolated(this.repoRoot, ["status", "--porcelain"], { env: this.env });
    const dirtyLines = st.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .filter((l) => {
        const rel = l.slice(3).trim().replace(/^"|"$/g, "");
        return rel !== ".hstack" && !rel.startsWith(".hstack/") && rel !== ".harness" && !rel.startsWith(".harness/");
      });
    if (dirtyLines.length) {
      return { ok: false, landed: false, code: "ERR_LAND_DIRTY", error: "메인 작업 폴더에 미정리 변경이 있어 안전 반영을 중단했습니다." };
    }
    const ff = await runGitIsolated(this.repoRoot, ["merge", "--ff-only", this.acceptedTip], { env: this.env, keepGlobalConfig: true });
    if (!ff.ok) {
      return { ok: false, landed: false, code: "ERR_LAND_CONFLICT", error: ff.stderr || ff.stdout };
    }
    return { ok: true, landed: true, mode: "ff-only", acceptedTip: this.acceptedTip };
  }
}
