// 계층 2 거버넌스: 선언적 쉘 명령 분류기, Git 원장, 증분 체크포인트 트랜스크립트 팩트 원장, 설정 로더
import { closeSync, constants as fsConst, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { defaultDataDir, isSymlink, normalizeRelPath, readJsonSafe, resolveGitRootFast, resolvePathRealOrMissing, runGit, safeParseJson, sha256, writeFileAtomic } from "../core/io.mjs";
import { CONFIG_DIR_NAME, CONFIG_FILE_NAME, DEFAULT_CONFIG, isExemptDocOrAssetPath, MARKERS, READ_TOOL_NAMES, RUN_CHECKS_TOOL_NAMES, sanitizePlainObject, SHELL_TOOL_NAMES, SUBAGENT_TOOL_NAMES, VERIFICATION_TOOL_NAMES, WRITE_TOOL_NAMES } from "./constants.mjs";
import { extractFilePathsFromToolArgs, extractWriteOperations, findSubagentPrompt, findSubagentType, MAX_TRANSCRIPT_BYTES, normalizeToolName, parseClaudeTranscript, unwrapLazyMcpCall } from "../host/host.mjs";
import { detectDestructiveEdit } from "./decide-gate.mjs";

const VERIFY_CMD_RE = /^\s*(?:(?:\.\/)?node_modules\/\.bin\/)?(?:node\s+(?:--test\b|--check\b|(?:\.\/)?test\/tiers\.mjs\b|(?:\.\/)?(?:tests?|scripts)\/[A-Za-z0-9_./-]*(?:test|check|verify|validate|lint)[A-Za-z0-9_./-]*\.m?js\b)|(?:npm|pnpm|yarn|bun|deno)\s+(?:(?:--prefix|--filter|--cwd|-[Cc])\s+\S+\s+)*(?:exec\s+|run\s+)?(?:test|lint|check|typecheck|build|vitest|tsc|eslint|playwright)\b|npx\s+(?:tsc|eslint|vitest|jest|playwright|biome)\b|playwright\s+test\b|python3?\s+-m\s+(?:unittest|pytest|py_compile|compileall|doctest|mypy|ruff|flake8)\b|(?:uv\s+run|uvx|poetry\s+run|pipenv\s+run)\s+(?:pytest|ruff|mypy|flake8|python3?\s+-m\s+unittest)\b|(?:pytest|vitest|jest|mocha|phpunit|rspec|ctest|shellcheck|tsc|eslint|ruff|mypy|flake8)\b|(?:cargo|go|dotnet|swift|flutter|mix|gradle|mvn|make)\s+(?:test|check|clippy|vet|build|analyze)\b|(?:ba)?sh\s+-n\b)/i;
const STRICT_READONLY_RE = /^\s*(?:git(?:\s+-C\s+[^\s;&|<>`$()]+)*\s+(?:status|diff|log|show|rev-parse|ls-files|describe|blame|grep|shortlog|branch(?:\s+(?:-[alrv]+|--list|--show-current|--all|--remotes|--verbose))*\s*$|tag(?:\s+(?:-l|--list)(?:\s+\S+)*)?\s*$|remote(?:\s+(?:-v|--verbose|show\s+\S+|get-url\s+\S+))?\s*$)|(?:hermes|omh)\s+(?:auth\s+status|status|config\s+(?:check|show|get|list)|version)\b|gh\s+(?:run|workflow|pr|issue|repo|release)\s+(?:list|view|status)\b|true\s*$|ls\b|cat\b|head\b|tail\b|wc\b|stat\b|file\b|pwd\b|which\b|env\s*$|printenv\b|id\b|whoami\b|uname\b|rg\b|grep\b|find\b|du\b|df\b|ps\b|jq\b|node\s+(?:-v|--version)\b)/i;
const SAFE_CD_RE = /^\s*cd\s+[^;&|<>`$()]+$/i;
const LEADING_ENV_RE = /^\s*(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)+/i;
const DANGEROUS_LEADING_ENV_RE = /(?:^|\s)(?:PYTHONSTARTUP|PYTHONPATH|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|BASH_ENV|ENV|GIT_SSH_COMMAND|NPM_CONFIG_SCRIPT_SHELL|NODE_OPTIONS)=/i;
const WRITE_HAZARD_RE = /(?:[\r\n]|\$\(|`|[()]|>>?|(?:^|\s)--(?:output|pre|ext-diff)(?==|\s|$)|\b(?:tee|rm|mv|cp|chmod|chown|mkdir|touch|ln|dd|install|truncate|curl|wget|eval)\b|\bsed\s+(?:-[a-z]*i|--in-place)\b|\bperl\b[^|;&]*\s-[a-z]*i(?:\S|\s|$)|\bfind\b[^|;&]*\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)(?=\s|$)|\bgit\s+(?:add|commit|push|checkout|switch|reset|restore|clean|rm|mv|apply|merge|rebase|cherry-pick|stash)\b|\bpython3?\s+[^\s|;&]*-c(?=\s|$)|\bnode\b[^|;&]*\s-(?:[a-z]*[ep](?=\s|$)|-eval|-print)|<<['"]?\w)/i;
const GIT_CONFIG_EXEC_RE = /\bgit\b[^|;&]*(?:\s-c(?:\S|\s|$)|\s--config-env(?==|\s|$))/;
const VERIFY_EXEC_INJECTION_RE = /(?:^|\s)(?:--import|--require|-r|--loader|--experimental-loader|--eval|--version|--help|-h|-V|--dry-run|--collect-only|--co|--no-run|--list|--list-tests|--listTests|--show-only)(?==|\s|$)|\bnode\b[^|;&]*\s-[a-z]*r(?=\s|$)|\bmake\b[^|;&]*\s-(?:[a-z]*[nfq](?=\s|$)|-just-print|--file(?==|\s|$))|\bgo\s+test\b[^|;&]*\s-list(?==|\s|$)|\bctest\b[^|;&]*\s-N(?=\s|$)|\bvitest\s+list\b/i;
const SAFE_REDIR_RE = /(?:^|\s)(?:2>&1|1>&2|(?:[12]|&)?>\s*\/dev\/null)(?=$|\s|&&|\|\||;|\||&)/g;
const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:[/?#][^\s]*)?$/i;
const CURL_SAFE_SHORT_RE = /^-[sSiILfkv]+$/;
const CURL_SAFE_LONG_FLAGS = new Set(["--silent", "--show-error", "--location", "--fail", "--fail-with-body", "--head", "--include", "--insecure", "--verbose", "--ipv4", "--ipv6"]);
const CURL_NUM_OPT_FLAGS = new Set(["-m", "--max-time", "--connect-timeout"]);
const CURL_NUM_OPT_EQ_RE = /^--(?:max-time|connect-timeout)=\d+(?:\.\d+)?$/;
const NUM_SECONDS_RE = /^\d+(?:\.\d+)?$/;

function isPathInsideRoot(filePath, rootDir) {
  if (!filePath || !rootDir) return false;
  const rel = normalizeRelPath(filePath, rootDir);
  return Boolean(rel && !isAbsolute(rel) && !rel.startsWith("/") && rel !== ".." && !rel.startsWith("../"));
}
function isLoopbackReadOnlyCurlPart(part) {
  const toks = tokenizeShellSegment(part);
  if (!toks.length) return false;
  let idx = 0;
  while (idx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[idx])) {
    if (DANGEROUS_LEADING_ENV_RE.test(toks[idx])) return false;
    idx++;
  }
  if (toks[idx] !== "curl" && !toks[idx]?.endsWith("/curl")) return false;
  let hasUrl = false;
  for (let i = idx + 1; i < toks.length; i++) {
    const t = toks[i];
    if (CURL_SAFE_SHORT_RE.test(t) || CURL_SAFE_LONG_FLAGS.has(t) || CURL_NUM_OPT_EQ_RE.test(t)) continue;
    if (CURL_NUM_OPT_FLAGS.has(t)) {
      if (i + 1 >= toks.length || !NUM_SECONDS_RE.test(toks[++i])) return false;
      continue;
    }
    if (LOOPBACK_URL_RE.test(t)) { hasUrl = true; continue; }
    return false;
  }
  return hasUrl;
}
function isLoopbackReadOnlyCurl(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  const { segs, hasNonAnd, hasHazard } = analyzeShell(cmd.trim().replace(SAFE_REDIR_RE, " ").trim());
  if (!segs.length || hasNonAnd || hasHazard) return false;
  return segs.some(isLoopbackReadOnlyCurlPart) && segs.every((p) => isLoopbackReadOnlyCurlPart(p) || isReadOnlyPart(p) || SAFE_CD_RE.test(tokenizeShellSegment(p).join(" ") || p));
}
function shellTouchesOutsideOnly(cmd, baseCwd, gitRoot) {
  if (!cmd || !gitRoot) return false;
  if (isLoopbackReadOnlyCurl(cmd)) return true;
  const cleaned = String(cmd).trim().replace(SAFE_REDIR_RE, " ").trim();
  const { segs, hasHazard } = analyzeShell(cleaned);
  if (!segs.length || hasHazard || cleaned.includes("$")) return false;
  const realGitRoot = resolvePathRealOrMissing(gitRoot).realAbs ?? resolve(gitRoot);
  if (cleaned.includes(gitRoot) || cleaned.includes(realGitRoot)) return false;
  let curBase = resolvePathRealOrMissing(baseCwd || gitRoot).realAbs ?? resolve(baseCwd || gitRoot);
  let sawOutsideGit = false;
  for (const seg of segs) {
    const toks = tokenizeShellSegment(seg);
    if (!toks.length) continue;
    let idx = 0;
    while (idx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[idx])) {
      if (DANGEROUS_LEADING_ENV_RE.test(toks[idx]) || /^(?:GIT_WORK_TREE|GIT_DIR)=/.test(toks[idx])) return false;
      idx++;
    }
    const bin = toks[idx] ?? "";
    if (bin === "cd") {
      if (toks.length !== idx + 2) return false;
      const res = resolvePathRealOrMissing(resolve(curBase, toks[idx + 1]));
      if (res.unresolvable || !res.realAbs || res.realAbs === realGitRoot || isPathInsideRoot(res.realAbs, realGitRoot)) return false;
      curBase = res.realAbs;
      continue;
    }
    if (isReadOnlyPart(seg) || isLoopbackReadOnlyCurlPart(seg)) continue;
    if (bin === "git" || bin.endsWith("/git")) {
      if (GIT_CONFIG_EXEC_RE.test(seg) || /\b(?:--work-tree|--git-dir)\b/.test(seg)) return false;
      let targetDir = curBase;
      const rest = [];
      for (let i = idx + 1; i < toks.length; i++) {
        if (toks[i] === "-C" && toks[i + 1]) { targetDir = resolve(curBase, toks[++i]); }
        else if (toks[i].startsWith("-C") && toks[i].length > 2) { targetDir = resolve(curBase, toks[i].slice(2)); }
        else rest.push(toks[i]);
      }
      const targetRes = resolvePathRealOrMissing(targetDir);
      if (targetRes.unresolvable || !targetRes.realAbs) return false;
      const realTarget = targetRes.realAbs;
      const targetRoot = resolveGitRootFast(realTarget) || realTarget;
      if (realTarget === realGitRoot || targetRoot === realGitRoot || isPathInsideRoot(realTarget, realGitRoot) || isPathInsideRoot(targetRoot, realGitRoot)) return false;
      for (let i = 1; i < rest.length; i++) {
        const arg = rest[i];
        if (!arg || arg.startsWith("-")) continue;
        if (arg.includes("/") || arg.startsWith(".")) {
          const cand = resolvePathRealOrMissing(resolve(realTarget, arg));
          if (cand.unresolvable || !cand.realAbs || cand.realAbs === realGitRoot || isPathInsideRoot(cand.realAbs, realGitRoot)) return false;
        }
      }
      sawOutsideGit = true;
      continue;
    }
    return false;
  }
  return sawOutsideGit;
}

export function tokenizeShellSegment(seg) {
  const out = []; let cur = "", q = "", inTok = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (q) { if (q === "'" || ch !== "\\") { if (ch === q) q = ""; else cur += ch; } else if (i + 1 < seg.length) cur += seg[++i]; continue; }
    if (ch === "'" || ch === '"') { q = ch; inTok = true; continue; }
    if (ch === "\\" && i + 1 < seg.length) { cur += seg[++i]; inTok = true; continue; }
    if (/\s/.test(ch)) { if (inTok) { out.push(cur); cur = ""; inTok = false; } continue; }
    cur += ch; inTok = true;
  }
  if (inTok) out.push(cur);
  return out;
}
function analyzeShell(cmd) {
  const segs = []; let cur = "", q = "", hasNonAnd = false, hasHazard = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i], nx = cmd[i + 1];
    if (q) { if (q === '"' && ((ch === "$" && nx === "(") || ch === "`")) hasHazard = true; cur += ch; if (ch === "\\" && q === '"' && i + 1 < cmd.length) cur += cmd[++i]; else if (ch === q) q = ""; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "\\" && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (ch === "`" || (ch === "$" && nx === "(") || ch === "(" || ch === ")" || ch === "\r" || ch === ">" || (ch === "<" && nx === "<")) hasHazard = true;
    if (ch === ";" || ch === "\n") { if (ch === "\n") hasHazard = true; hasNonAnd = true; if (cur.trim()) segs.push(cur.trim()); cur = ""; continue; }
    if (ch === "&" && nx === "&") { if (cur.trim()) segs.push(cur.trim()); cur = ""; i++; continue; }
    if (ch === "|" && nx === "|") { hasNonAnd = true; if (cur.trim()) segs.push(cur.trim()); cur = ""; i++; continue; }
    if (ch === "|" || ch === "&") { hasNonAnd = true; if (cur.trim()) segs.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return { segs, hasNonAnd, hasHazard };
}
export const splitShellSegments = (cmd) => analyzeShell(String(cmd ?? "")).segs;
function segHazard(part) {
  const u = tokenizeShellSegment(part).join(" ");
  return WRITE_HAZARD_RE.test(part) || WRITE_HAZARD_RE.test(u) || GIT_CONFIG_EXEC_RE.test(part) || GIT_CONFIG_EXEC_RE.test(u) || DANGEROUS_LEADING_ENV_RE.test(part) || DANGEROUS_LEADING_ENV_RE.test(u);
}
function isVerifyPart(part) {
  if (DANGEROUS_LEADING_ENV_RE.test(part)) return false;
  const noEnv = part.replace(LEADING_ENV_RE, "").trim();
  const core = (tokenizeShellSegment(noEnv).join(" ") || noEnv).replace(LEADING_ENV_RE, "").trim();
  return VERIFY_CMD_RE.test(core) && !VERIFY_EXEC_INJECTION_RE.test(core);
}
const isReadOnlyPart = (part) => STRICT_READONLY_RE.test(tokenizeShellSegment(part).join(" ") || part) && !segHazard(part);
export function classifyCommand(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return "other";
  const { segs, hasNonAnd, hasHazard } = analyzeShell(cmd.trim().replace(SAFE_REDIR_RE, " ").trim());
  if (!segs.length) return "other";
  if (hasHazard || segs.some(segHazard)) return "mutation";
  if (!hasNonAnd && segs.some(isVerifyPart) && segs.every((p) => isVerifyPart(p) || isReadOnlyPart(p) || SAFE_CD_RE.test(tokenizeShellSegment(p).join(" ") || p))) return "verification";
  return segs.every(isReadOnlyPart) ? "readonly" : "mutation";
}
export function isStrictlyReadOnlyShell(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  const { segs, hasHazard } = analyzeShell(cmd.trim().replace(SAFE_REDIR_RE, " ").trim());
  return segs.length > 0 && !hasHazard && segs.every(isReadOnlyPart);
}
export function loadProjectConfig(cwd = process.cwd(), knownRoot = null) {
  const root = knownRoot || resolveGitRootFast(cwd) || resolve(cwd), p = join(root, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
  const raw = readJsonSafe(p, null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_CONFIG, _configPath: null };
  const c = sanitizePlainObject(raw), nt = Number(c.nativeVerifyTimeoutMs);
  return {
    ...DEFAULT_CONFIG, ...c,
    auditMode: ["auto", "always", "off"].includes(c.auditMode) ? c.auditMode : DEFAULT_CONFIG.auditMode,
    hamMode: ["on", "off"].includes(c.hamMode) ? c.hamMode : DEFAULT_CONFIG.hamMode,
    language: typeof c.language === "string" && c.language.trim() ? c.language.trim() : DEFAULT_CONFIG.language,
    proseMode: ["advisory", "strict", "off"].includes(c.proseMode) ? c.proseMode : DEFAULT_CONFIG.proseMode,
    sensitivePaths: Array.isArray(c.sensitivePaths) ? c.sensitivePaths.filter((x) => typeof x === "string" && x.trim()) : [],
    ...(Number.isFinite(nt) && nt >= 1000 ? { nativeVerifyTimeoutMs: Math.floor(nt) } : {}),
    _configPath: p,
  };
}
export function readGitLedger(cwd = process.cwd()) {
  const root = resolveGitRootFast(cwd);
  if (!root) return { available: false, gitRoot: null, branch: "", head: "", modifiedFiles: [], untrackedFiles: [], allDirtyFiles: [], diffStatLines: 0 };
  const st = runGit(root, ["status", "--porcelain=v2", "--branch", "-z", "-uall"]);
  const mod = [], unt = [];
  let head = "", branch = "", hasHead = false;
  if (st.ok && st.stdout) {
    const entries = st.stdout.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e) continue;
      if (e.startsWith("# branch.oid ")) { const oid = e.slice(13).trim(); hasHead = /^[0-9a-f]{7,64}$/i.test(oid); if (hasHead) head = oid.slice(0, 7); }
      else if (e.startsWith("# branch.head ")) branch = e.slice(14).trim();
      else if (e.startsWith("1 ")) mod.push(e.split(" ").slice(8).join(" "));
      else if (e.startsWith("2 ")) { mod.push(e.split(" ").slice(9).join(" ")); i++; }
      else if (e.startsWith("u ")) mod.push(e.split(" ").slice(10).join(" "));
      else if (e.startsWith("? ")) unt.push(e.slice(2));
    }
  }
  const sum = (r) => (r.ok ? r.stdout.split(/\r?\n/).reduce((a, l) => { const [x, y] = l.split("\t"); return a + (Number(x) || 0) + (Number(y) || 0); }, 0) : 0);
  const diffStatLines = mod.length === 0 ? 0 : (hasHead ? sum(runGit(root, ["diff", "HEAD", "--numstat"])) : sum(runGit(root, ["diff", "--numstat"])) + sum(runGit(root, ["diff", "--cached", "--numstat"])));
  return { available: true, gitRoot: root, branch: hasHead ? (branch === "(detached)" ? "HEAD" : branch) : "", head, modifiedFiles: mod, untrackedFiles: unt, allDirtyFiles: [...new Set([...mod, ...unt])], diffStatLines };
}
export function detectTestInfrastructure(cwd = process.cwd()) {
  const root = resolveGitRootFast(cwd) || resolve(cwd), pkg = readJsonSafe(join(root, "package.json"), null);
  const hasPkg = Boolean(pkg?.scripts?.test && !/no test specified/i.test(pkg.scripts.test));
  const hasTestDir = ["test", "tests", "__tests__"].some((d) => existsSync(join(root, d)));
  const hasPy = existsSync(join(root, "pytest.ini")) || existsSync(join(root, "pyproject.toml"));
  const hasCargo = existsSync(join(root, "Cargo.toml")), hasGo = existsSync(join(root, "go.mod"));
  const runners = [...(hasPkg ? ["npm test"] : []), ...(hasTestDir ? ["node --test"] : []), ...(hasPy ? ["pytest"] : []), ...(hasCargo ? ["cargo test"] : []), ...(hasGo ? ["go test ./..."] : [])];
  return { detected: runners.length > 0, runners };
}
export function classifySubagentRole(subType = "", prompt = "", roleTitle = "", args = {}) {
  const t = String(subType ?? "").trim(), p = String(prompt ?? "");
  if (/(?:^|:)(?:ham-auditor|hstack-auditor)$/i.test(t)) return "auditor";
  if (/(?:^|:)(?:ham-challenger|hstack-challenger)$/i.test(t)) return "challenger";
  if (/(?:^|:)(?:ham-agent|hstack-worker)$/i.test(t)) return "worker";
  if (/^research$/i.test(t)) {
    if (/(?:^|[\s"'`(/\\])agents[/\\](?:ham-auditor|hstack-auditor)\.md\b/i.test(p)) return "auditor";
    if (/(?:^|[\s"'`(/\\])agents[/\\](?:ham-challenger|hstack-challenger)\.md\b/i.test(p)) return "challenger";
  }
  if (/^self$/i.test(t)) {
    const ws = String(args?.Workspace ?? args?.workspace ?? "").toLowerCase();
    if (ws === "share" || ws === "branch" || /agents[/\\](?:ham-agent|hstack-worker)\.md\b/i.test(p)) return "worker";
  }
  return "other";
}
function resolveTranscriptPath(tp) {
  if (!tp || typeof tp !== "string") return null;
  const n = basename(tp);
  if (n === "transcript.jsonl" || n === "transcript_full.jsonl") {
    const d = dirname(tp), full = join(d, "transcript_full.jsonl"), sh = join(d, "transcript.jsonl");
    return (existsSync(full) && !isSymlink(full)) ? full : ((existsSync(sh) && !isSymlink(sh)) ? sh : null);
  }
  return existsSync(tp) && !isSymlink(tp) ? tp : null;
}
function parseAgyLines(raw, startIdx = 0) {
  const events = []; let idx = startIdx;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = safeParseJson(line, null);
    if (!row || typeof row !== "object") continue;
    const stepIndex = Number.isFinite(Number(row.step_index ?? row.stepIndex)) ? Number(row.step_index ?? row.stepIndex) : idx;
    idx++;
    const type = String(row.type ?? "").toUpperCase();
    if (type === "USER_INPUT" && row.source !== "SYSTEM" && row.source !== "SYSTEM_SDK") events.push({ type: "USER_INPUT", stepIndex, content: String(row.content ?? row.text ?? "") });
    else if (type === "COMPACT_BOUNDARY") events.push({ type: "COMPACT_BOUNDARY", stepIndex, postTokens: Number(row.postTokens ?? 0) });
    else if (type === "PLANNER_RESPONSE") {
      const toolCalls = (Array.isArray(row.toolCalls ?? row.tool_calls) ? (row.toolCalls ?? row.tool_calls) : []).map((tc) => { const l = unwrapLazyMcpCall(tc.name ?? tc.toolName ?? "", tc.args ?? tc.arguments ?? tc.input ?? {}); return { id: tc.id ?? tc.toolUseId ?? "", name: l.toolName, args: l.toolArgs }; });
      const u = row.usage ?? (row.input_tokens !== undefined ? { input_tokens: row.input_tokens ?? 0, cache_creation_tokens: row.cache_creation_tokens ?? 0, cache_read_tokens: row.cache_read_tokens ?? 0 } : null);
      events.push({ type: "PLANNER_RESPONSE", stepIndex, toolCalls, content: String(row.content ?? ""), thinking: String(row.thinking ?? ""), usage: u });
    } else if (type === "TOOL_CALL") {
      const l = unwrapLazyMcpCall(row.name ?? row.toolName ?? "", row.args ?? row.arguments ?? row.input ?? {});
      events.push({ type: "TOOL_CALL", stepIndex, id: row.id ?? row.toolUseId ?? "", name: l.toolName, args: l.toolArgs });
    } else if (type === "SYSTEM_MESSAGE" && row.source === "SYSTEM") {
      const c = String(row.content ?? "");
      const bg = /\[Message\][^\n]*?\bsender=([0-9a-f-]{36}\/task-\d+)\b[^\n]*?\bcontent=Task id "\1" (finished|was canceled) with result:\r?\n([\s\S]*)$/.exec(c);
      if (bg) events.push({ type: "BG_TASK_RESULT", stepIndex, taskId: bg[1], outcome: bg[2] === "finished" ? "finished" : "canceled", content: bg[3].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, "") });
      else {
        const sub = /\[Message\][^\n]*?\bsender=([A-Za-z0-9-]{8,80})\b[^\n]*?\bcontent=([\s\S]*)$/.exec(c);
        if (sub) events.push({ type: "SUBAGENT_MESSAGE", stepIndex, senderId: sub[1], content: sub[2].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, "") });
      }
    } else if ((type === "TOOL_RESULT" || type === "GENERIC") && !(type === "GENERIC" && (row.source === "SYSTEM" || row.source === "SYSTEM_SDK"))) {
      events.push({ type: "TOOL_RESULT", stepIndex, toolUseId: row.toolUseId ?? row.tool_use_id ?? row.tool_call_id ?? "", toolName: normalizeToolName(row.toolName ?? row.name ?? ""), status: String(row.status ?? (row.error ? "ERROR" : "DONE")).toUpperCase(), content: String(row.content ?? row.output ?? ""), error: row.error ? String(row.error) : "" });
    }
  }
  return { events, nextIdx: idx };
}
function loadTranscript(tp) {
  const target = resolveTranscriptPath(tp);
  if (!target) return { available: false, events: [], host: "unknown" };
  const claude = parseClaudeTranscript(target);
  if (claude !== null) return { ...claude, host: "claude", resolvedPath: target };
  let fd = -1;
  try {
    fd = openSync(target, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return { available: false, events: [], host: "antigravity" };
    let raw = "", fileMeta = null;
    if (st.size > MAX_TRANSCRIPT_BYTES) {
      const len = Math.min(st.size, 12 * 1024 * 1024), buf = Buffer.allocUnsafe(len);
      raw = buf.subarray(0, readSync(fd, buf, 0, len, st.size - len)).toString("utf8");
      const nl = raw.indexOf("\n"); raw = nl >= 0 ? raw.slice(nl + 1) : "";
    } else {
      const buf = readFileSync(fd);
      raw = buf.toString("utf8");
      const nlOff = buf.lastIndexOf(0x0a) >= 0 ? buf.lastIndexOf(0x0a) + 1 : 0;
      if (nlOff === buf.length && nlOff > 0) {
        fileMeta = { dev: Number(st.dev), ino: Number(st.ino), size: Number(st.size), mtimeMs: Number(st.mtimeMs), byteOffset: nlOff, boundaryHash: sha256(Buffer.concat([buf.subarray(0, Math.min(256, nlOff)), buf.subarray(Math.max(0, nlOff - 256), nlOff)])) };
      }
    }
    const parsed = parseAgyLines(raw, 0);
    return { available: parsed.events.length > 0, events: parsed.events, nextIdx: parsed.nextIdx, fileMeta, host: "antigravity", resolvedPath: target };
  } catch { return { available: false, events: [], host: "unknown" }; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
export function findLastUserInputStepIndex(tp) {
  const l = loadTranscript(tp);
  if (!l.available) return null;
  let last = null;
  for (const ev of l.events) if (ev.type === "USER_INPUT") last = ev.stepIndex;
  return last;
}
function emptyLedger(cwd) {
  return {
    available: false, cwd, host: "unknown", turnIndex: 0, lastUserStepIndex: null, lastUserPrompt: "", lastPlannerReply: "", lastPlannerThinking: "",
    modifiedFiles: [], inRepoModifiedFiles: [], externalModifiedFiles: [], inspectedFiles: [], verificationCommands: [], failedVerifyCommands: [], destructiveSignals: [],
    turnCodeWrittenFiles: new Set(), hasNonExemptWrite: false, hasInRepoNonExemptWrite: false, lastWriteStepIndex: -1, lastInRepoWriteStepIndex: -1, lastVerifyStepIndex: -1, lastFailedVerifyStepIndex: -1,
    lastVerifyKey: null, lastPassVerifyKey: null, lastPassPlannerVerifyKey: null, lastFailedVerifyKey: null, lastFailedPlannerVerifyKey: null,
    lastGateStepIndex: -1, lastGatePassed: false, consecutiveVerifyFailures: 0, consecutiveGateDenials: 0,
    auditVerdict: null, lastAuditStepIndex: -1, preflightVerdict: null, preflightConsecutiveRejects: 0, preflightExhausted: false,
    turnWorkerCompleted: false, hasPendingAsyncWork: false, hasShellExecution: false, hasToolActivity: false, latestContextTokens: 0, isThrashing: false,
  };
}
function tryIncremental(target, cp, cfgHash) {
  if (!cp || cp.schemaVersion !== 2 || cp.configHash !== cfgHash || !cp.state) return null;
  let fd = -1;
  try {
    fd = openSync(target, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_TRANSCRIPT_BYTES || Number(st.dev) !== cp.dev || Number(st.ino) !== cp.ino || Number(st.size) < cp.byteOffset) return null;
    const hashAt = (off) => {
      if (off <= 0) return sha256("");
      const hl = Math.min(256, off), hb = Buffer.allocUnsafe(hl), tb = Buffer.allocUnsafe(hl);
      return sha256(Buffer.concat([hb.subarray(0, readSync(fd, hb, 0, hl, 0)), tb.subarray(0, readSync(fd, tb, 0, hl, off - hl))]));
    };
    if (hashAt(cp.byteOffset) !== cp.boundaryHash) return null;
    const dLen = Number(st.size) - cp.byteOffset;
    if (dLen === 0) return { events: [], nextIdx: cp.stepIndex, unchanged: true, fileMeta: cp };
    const buf = Buffer.allocUnsafe(dLen), chunk = buf.subarray(0, readSync(fd, buf, 0, dLen, cp.byteOffset));
    const nl = chunk.lastIndexOf(0x0a) >= 0 ? chunk.lastIndexOf(0x0a) + 1 : 0;
    const parsed = parseAgyLines(chunk.subarray(0, nl).toString("utf8"), cp.stepIndex);
    const nextOff = cp.byteOffset + nl;
    return { events: parsed.events, nextIdx: parsed.nextIdx, unchanged: false, fileMeta: { dev: Number(st.dev), ino: Number(st.ino), size: Number(st.size), mtimeMs: Number(st.mtimeMs), byteOffset: nextOff, boundaryHash: nl > 0 ? hashAt(nextOff) : cp.boundaryHash } };
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
export function readTurnLedger(transcriptPath, cwd = process.cwd(), opts = {}) {
  const gitRoot = resolveGitRootFast(cwd) || resolve(cwd), cfg = loadProjectConfig(cwd, gitRoot);
  const cfgHash = sha256(JSON.stringify({ a: cfg.auditMode, s: cfg.sensitivePaths })).slice(0, 16);
  const cpDir = opts.dataDir !== undefined ? opts.dataDir : defaultDataDir(), target = resolveTranscriptPath(transcriptPath);
  let cpFile = null;
  if (cpDir && target && existsSync(resolve(cpDir)) && !isSymlink(resolve(cpDir))) {
    try { cpFile = join(resolve(cpDir), "ledger-checkpoints", `${sha256(`${realpathSync(target)}::${gitRoot}`)}.json`); } catch {}
  }
  let inc = null, savedState = null;
  if (cpFile && existsSync(cpFile) && !isSymlink(cpFile)) {
    const cp = readJsonSafe(cpFile, null, 2 * 1024 * 1024);
    if (cp) { inc = tryIncremental(target, cp, cfgHash); if (inc) savedState = cp.state; }
  }
  const loaded = inc ? { available: true, host: "antigravity", ...inc, resolvedPath: target } : loadTranscript(transcriptPath);
  if (!loaded.available) return emptyLedger(cwd);
  const base = savedState ? { ...emptyLedger(cwd), ...savedState.base, cwd, turnCodeWrittenFiles: new Set() } : emptyLedger(cwd);
  base.available = true; base.host = loaded.host;
  const callById = new Map(savedState?.callById ?? []);
  const subLaunches = new Map(savedState?.subLaunches ?? []), pendingSubs = new Set(savedState?.pendingSubs ?? []);
  const bgTasks = new Map(savedState?.bgTasks ?? []);
  let turnCalls = (savedState?.turnCalls ?? []).map((c) => (c?.id && callById.has(c.id) ? callById.get(c.id) : c));
  const savedIdx = Array.isArray(savedState?.pendingIdx) ? savedState.pendingIdx : null;
  let pendingCalls = (savedState?.pendingCalls ?? []).map((c, i) => (c?.id && callById.has(c.id) ? callById.get(c.id) : (savedIdx && savedIdx[i] >= 0 ? turnCalls[savedIdx[i]] : c)));
  let lastShellWrite = Number.isFinite(Number(savedState?.lastShellWrite)) ? Number(savedState.lastShellWrite) : -1;
  let lastInRepoShellWrite = Number.isFinite(Number(savedState?.lastInRepoShellWrite)) ? Number(savedState.lastInRepoShellWrite) : -1;

  const resetTurn = (stepIndex, prompt) => {
    Object.assign(base, emptyLedger(cwd), { available: true, host: loaded.host, turnIndex: base.turnIndex + 1, lastUserStepIndex: stepIndex, lastUserPrompt: prompt, latestContextTokens: base.latestContextTokens });
    pendingCalls = []; turnCalls = []; lastShellWrite = -1; lastInRepoShellWrite = -1; pendingSubs.clear();
  };
  const applyShell = (cmd, kind, outcome, stepIndex, vk = null, pk = null) => {
    base.hasShellExecution = true;
    const stripped = String(cmd ?? "").replace(SAFE_REDIR_RE, " ").trim(), parts = stripped ? splitShellSegments(stripped) : [];
    const gitCommitOnly = parts.length > 0 && parts.every((p) => /^git(?:\s+-C\s+\S+)*\s+(?:add|commit)\b/i.test(tokenizeShellSegment(p).join(" ") || p));
    const loopbackRo = isLoopbackReadOnlyCurl(stripped);
    if (stripped && !gitCommitOnly && !loopbackRo && (kind === "mutation" || parts.some(segHazard))) {
      lastShellWrite = Math.max(lastShellWrite, stepIndex);
      if (!shellTouchesOutsideOnly(stripped, cwd, gitRoot)) lastInRepoShellWrite = Math.max(lastInRepoShellWrite, stepIndex);
    }
    if (kind !== "verification") return;
    if (outcome === "pass") {
      base.verificationCommands.push({ command: cmd, stepIndex, outcome: "pass" });
      base.lastVerifyStepIndex = stepIndex; base.lastPassVerifyKey = vk; base.lastPassPlannerVerifyKey = pk; base.lastVerifyKey = vk; base.consecutiveVerifyFailures = 0;
    } else if (outcome === "fail") {
      base.failedVerifyCommands.push({ command: cmd, stepIndex });
      base.lastFailedVerifyStepIndex = stepIndex; base.lastFailedVerifyKey = vk; base.lastFailedPlannerVerifyKey = pk; base.consecutiveVerifyFailures++;
    }
  };
  const applySub = (role, out, failed, stepIndex) => {
    if (failed) return;
    const lastLine = String(out ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
    if (role === "auditor" && (lastLine === MARKERS.AUDIT_VERDICT_PASS || lastLine === MARKERS.AUDIT_VERDICT_FAIL)) {
      base.auditVerdict = lastLine === MARKERS.AUDIT_VERDICT_PASS ? "pass" : "fail"; base.lastAuditStepIndex = stepIndex;
    } else if (role === "challenger") {
      if (lastLine === MARKERS.PREFLIGHT_VERDICT_PASS && !base.preflightExhausted) { base.preflightVerdict = "pass"; base.preflightConsecutiveRejects = 0; }
      else if (lastLine === MARKERS.PREFLIGHT_VERDICT_CONDITIONAL && !base.preflightExhausted) { base.preflightVerdict = "conditional"; base.preflightConsecutiveRejects = 0; }
      else if (lastLine === MARKERS.PREFLIGHT_VERDICT_REJECT) { base.preflightVerdict = "reject"; if (++base.preflightConsecutiveRejects >= 2) base.preflightExhausted = true; }
    } else if (role === "worker") base.turnWorkerCompleted = true;
  };
  const recCall = (tc, stepIndex) => {
    const name = normalizeToolName(tc.name), args = tc.args ?? {};
    const rec = { id: tc.id || "", name, args, stepIndex, failed: false, modifiedRels: [], nonExemptWrite: false, inRepoNonExemptWrite: false, inspectedRels: [], signals: [], subagentRole: null };
    if (tc.id) callById.set(tc.id, rec);
    pendingCalls.push(rec); turnCalls.push(rec);
    if (WRITE_TOOL_NAMES.has(name) && args?.dryRun !== true) {
      for (const p of extractFilePathsFromToolArgs(name, args, cwd)) {
        const real = resolvePathRealOrMissing(isAbsolute(p) ? p : resolve(cwd, p)).realAbs ?? p;
        const rel = normalizeRelPath(real, gitRoot);
        if (rel) {
          rec.modifiedRels.push(rel);
          if (!isExemptDocOrAssetPath(rel)) {
            rec.nonExemptWrite = true;
            if (isPathInsideRoot(real, gitRoot)) rec.inRepoNonExemptWrite = true;
          }
        }
      }
      if (rec.modifiedRels.length === 0) { rec.nonExemptWrite = true; rec.inRepoNonExemptWrite = true; }
      for (const op of extractWriteOperations(name, args, cwd)) {
        const rel = normalizeRelPath(op.path, gitRoot);
        if (rel && !isExemptDocOrAssetPath(rel)) rec.signals.push(...detectDestructiveEdit({ target: op.target, replacement: op.replacement, filePath: rel, customSensitivePatterns: cfg.sensitivePaths }).signals);
      }
    } else if (READ_TOOL_NAMES.has(name)) {
      for (const p of extractFilePathsFromToolArgs(name, args, cwd)) { const rel = normalizeRelPath(p, gitRoot); if (rel) rec.inspectedRels.push(rel); }
    } else if (SUBAGENT_TOOL_NAMES.has(name)) rec.subagentRole = classifySubagentRole(findSubagentType(args), findSubagentPrompt(args), args?.Role ?? "", args);
  };
  for (const ev of loaded.events) {
    if (ev.type === "COMPACT_BOUNDARY") { base.latestContextTokens = ev.postTokens; continue; }
    if (ev.type === "USER_INPUT") { resetTurn(ev.stepIndex, ev.content ?? ""); continue; }
    if (ev.type === "PLANNER_RESPONSE") {
      if (ev.content) base.lastPlannerReply = ev.content;
      if (ev.thinking) base.lastPlannerThinking = ev.thinking;
      if (ev.usage) { const t = (Number(ev.usage.input_tokens) || 0) + (Number(ev.usage.cache_read_tokens) || 0) + (Number(ev.usage.cache_creation_tokens) || 0); if (t > 0) base.latestContextTokens = t; }
      if (ev.toolCalls?.length) { pendingCalls = []; for (const tc of ev.toolCalls) recCall(tc, ev.stepIndex); }
    } else if (ev.type === "TOOL_CALL") recCall(ev, ev.stepIndex);
    else if (ev.type === "TOOL_RESULT") {
      let meta = ev.toolUseId ? callById.get(ev.toolUseId) : null;
      if (meta) { const ix = pendingCalls.indexOf(meta); if (ix >= 0) pendingCalls.splice(ix, 1); }
      else if (!ev.toolUseId && pendingCalls.length > 0) {
        const ix = ev.toolName ? pendingCalls.findIndex((c) => c.name === ev.toolName) : 0;
        meta = ix >= 0 ? pendingCalls.splice(ix, 1)[0] : null;
      }
      const tn = normalizeToolName(ev.toolName || meta?.name || ""), failed = (ev.status !== "DONE" && ev.status !== "RUNNING") || Boolean(ev.error), out = String(ev.content ?? "");
      if (meta && failed) meta.failed = true;
      if (SHELL_TOOL_NAMES.has(tn)) {
        const sk = loaded.host === "claude" ? (ev.toolUseId || meta?.id || null) : String(ev.stepIndex);
        const pk = loaded.host === "antigravity" && Number.isFinite(Number(meta?.stepIndex)) ? String(meta.stepIndex) : null;
        if (RUN_CHECKS_TOOL_NAMES.has(tn) && Array.isArray(meta?.args?.commands)) {
          for (const c of meta.args.commands) {
            const cs = String(c?.command ?? "").trim();
            if (!cs) continue;
            const pass = !failed && ev.status === "DONE" && new RegExp(`\\[PASS[^\\]]*\\]\\s+${String(c?.name ?? cs).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(out);
            applyShell(cs, classifyCommand(cs), pass ? "pass" : "fail", ev.stepIndex, sk, pk);
          }
        } else {
          const cmd = String(meta?.args?.CommandLine ?? meta?.args?.command ?? ""), kind = classifyCommand(cmd);
          if (loaded.host === "antigravity" && tn === "run_command" && ev.status === "RUNNING") {
            const tm = /^Tool is running as a background task with task id:\s*([0-9a-f-]{36}\/task-\d+)\b/m.exec(out);
            if (tm) bgTasks.set(tm[1], { cmd, kind, turnIndex: base.turnIndex, vk: String(ev.stepIndex), pk });
          } else if (ev.status !== "RUNNING") {
            const ec = loaded.host === "antigravity" && tn === "run_command" ? (/^Command exited with code (-?\d+)\.$/m.exec(out.split(/\r?\nCommand output:\r?\n/, 1)[0])?.[1] ?? null) : null;
            const ok = loaded.host === "antigravity" && tn === "run_command" ? (!failed && ec === "0") : !failed;
            if (loaded.host !== "antigravity" || tn !== "run_command" || failed || ec !== null) applyShell(cmd, kind, ok ? "pass" : "fail", ev.stepIndex, sk, pk);
          }
        }
      } else if (VERIFICATION_TOOL_NAMES.has(tn)) {
        base.lastGateStepIndex = ev.stepIndex;
        base.lastGatePassed = !failed && /"passed"\s*:\s*true|검증 통과/i.test(out);
        base.consecutiveGateDenials = base.lastGatePassed ? 0 : base.consecutiveGateDenials + 1;
      } else if (SUBAGENT_TOOL_NAMES.has(tn) && ev.status !== "RUNNING") {
        const cm = !failed && out.includes("Created the following subagent") ? /"conversationId"\s*:\s*"([^"]+)"/.exec(out) : null;
        if (cm) { subLaunches.set(cm[1], { role: meta?.subagentRole, turnIndex: base.turnIndex }); pendingSubs.add(cm[1]); }
        else applySub(meta?.subagentRole, out, failed, ev.stepIndex);
      }
    } else if (ev.type === "BG_TASK_RESULT") {
      const t = bgTasks.get(ev.taskId);
      if (t && t.turnIndex === base.turnIndex) {
        bgTasks.delete(ev.taskId);
        const ec = /^Command exited with code (-?\d+)\.$/m.exec(ev.content.split(/\r?\nCommand output:\r?\n/, 1)[0])?.[1] ?? null;
        applyShell(t.cmd, t.kind, ev.outcome !== "canceled" && ec === "0" ? "pass" : "fail", ev.stepIndex, t.vk, t.pk);
      }
    } else if (ev.type === "SUBAGENT_MESSAGE") {
      pendingSubs.delete(ev.senderId);
      const l = subLaunches.get(ev.senderId);
      if (l && l.turnIndex === base.turnIndex) applySub(l.role, ev.content, false, ev.stepIndex);
    }
  }
  const mod = new Set(), ins = new Set(), sigs = new Set();
  let lastToolW = -1, lastInRepoToolW = -1;
  for (const r of turnCalls) {
    if (r.failed) continue;
    for (const f of r.modifiedRels) mod.add(f);
    for (const f of r.inspectedRels) ins.add(f);
    for (const s of r.signals) sigs.add(s);
    if (r.nonExemptWrite) lastToolW = Math.max(lastToolW, r.stepIndex);
    if (r.inRepoNonExemptWrite) lastInRepoToolW = Math.max(lastInRepoToolW, r.stepIndex);
  }
  base.lastWriteStepIndex = Math.max(lastToolW, lastShellWrite);
  base.lastInRepoWriteStepIndex = Math.max(lastInRepoToolW, lastInRepoShellWrite);
  base.modifiedFiles = [...mod]; base.inspectedFiles = [...ins]; base.destructiveSignals = [...sigs];
  base.inRepoModifiedFiles = base.modifiedFiles.filter((f) => isPathInsideRoot(f, gitRoot));
  base.externalModifiedFiles = base.modifiedFiles.filter((f) => !isPathInsideRoot(f, gitRoot));
  base.turnCodeWrittenFiles = new Set(base.modifiedFiles.filter((f) => !isExemptDocOrAssetPath(f)));
  base.hasNonExemptWrite = base.turnCodeWrittenFiles.size > 0;
  base.hasInRepoNonExemptWrite = base.inRepoModifiedFiles.some((f) => !isExemptDocOrAssetPath(f));
  base.hasToolActivity = turnCalls.length > 0;
  base.hasPendingAsyncWork = loaded.host === "claude" ? Boolean(loaded.hasPendingAsyncWork) : (pendingSubs.size > 0 || [...bgTasks.values()].some((t) => t.turnIndex === base.turnIndex));
  base.isThrashing = base.consecutiveVerifyFailures >= 2 || base.consecutiveGateDenials >= 2;
  if (cpFile && !loaded.unchanged && loaded.host === "antigravity" && loaded.fileMeta) {
    try {
      const refIdx = new Map(turnCalls.map((c, i) => [c, i]));
      writeFileAtomic(cpFile, JSON.stringify({
        schemaVersion: 2, configHash: cfgHash, ...loaded.fileMeta, stepIndex: loaded.nextIdx ?? 0,
        state: { base: { ...base, turnCodeWrittenFiles: [] }, callById: [...callById.entries()], subLaunches: [...subLaunches.entries()], pendingSubs: [...pendingSubs], bgTasks: [...bgTasks.entries()], turnCalls, pendingCalls, pendingIdx: pendingCalls.map((c) => refIdx.get(c) ?? -1), lastShellWrite, lastInRepoShellWrite },
      }), 0o600);
    } catch {}
  }
  return base;
}
