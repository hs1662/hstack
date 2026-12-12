// loop2 평가기: 선언적 불변식 규칙 검사, 1-hop 고속 검증 명령 축소, 비동기 검증 실행(동기 실행 0건)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hasUnsafePathSymlink, isSymlink, readJsonSafe, runSubprocessAsync } from "../core/io.mjs";
import { runNativeVerifyAsync } from "../governance/native-harness.mjs";

const RULES_REL_DIR = ".hstack/rules";
const RE_MAX_LEN = 256;
const NESTED_QUANT_RE = /\([^)]*[+*][^)]*\)[+*]/;

function globToRegex(glob) {
  let out = "^";
  const s = String(glob ?? "").replace(/\\/g, "/");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "*" && s[i + 1] === "*") {
      if (s[i + 2] === "/") { out += "(?:.+/)?"; i += 2; }
      else { out += ".*"; i += 1; }
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if ("\\^$.|+()[]{}".includes(c)) out += `\\${c}`;
    else out += c;
  }
  return new RegExp(`${out}$`);
}

export function validateDeclarativeRule(rule) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return { valid: false, reason: "rule must be object" };
  if (typeof rule.id !== "string" || !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(rule.id)) return { valid: false, reason: "invalid rule.id" };
  if (rule.kind !== "forbid_regex" && rule.kind !== "require_regex") return { valid: false, reason: "invalid rule.kind" };
  if (typeof rule.pattern !== "string" || !rule.pattern || rule.pattern.length > RE_MAX_LEN || NESTED_QUANT_RE.test(rule.pattern)) {
    return { valid: false, reason: "invalid or unsafe regex pattern" };
  }
  const flags = typeof rule.flags === "string" ? rule.flags : "";
  if (/[^imsug]/.test(flags)) return { valid: false, reason: "invalid regex flags" };
  try { new RegExp(rule.pattern, flags.replace(/g/g, "")); } catch { return { valid: false, reason: "regex compile failed" }; }
  if (!Array.isArray(rule.fileGlobs) || !rule.fileGlobs.length || rule.fileGlobs.some((g) => typeof g !== "string" || !g.trim())) {
    return { valid: false, reason: "invalid fileGlobs" };
  }
  return { valid: true };
}

function walkFiles(root, dir = root, out = []) {
  if (!existsSync(dir) || isSymlink(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      walkFiles(root, full, out);
    } else if (e.isFile()) {
      out.push(full.slice(root.length + 1).replace(/\\/g, "/"));
    }
  }
  return out;
}

export function runDeclarativeRules(repoRoot, rulesOverride = null) {
  const root = resolve(repoRoot);
  if (hasUnsafePathSymlink(root)) return { passed: false, totalRules: 0, violations: [{ ruleId: "symlink", file: root, message: "심볼릭 링크 저장소 금지" }] };
  const rules = [];
  if (Array.isArray(rulesOverride)) {
    rules.push(...rulesOverride);
  } else {
    const dir = join(root, RULES_REL_DIR);
    if (existsSync(dir) && !isSymlink(dir)) {
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!e.isFile() || !e.name.endsWith(".json") || e.isSymbolicLink()) continue;
        const parsed = readJsonSafe(join(dir, e.name), null);
        if (parsed) rules.push(parsed);
      }
    }
  }
  const allFiles = rules.length ? walkFiles(root) : [];
  const violations = [];
  for (const rule of rules) {
    const check = validateDeclarativeRule(rule);
    if (!check.valid) { violations.push({ ruleId: String(rule?.id ?? "unknown"), file: RULES_REL_DIR, message: check.reason }); continue; }
    const globs = rule.fileGlobs.map(globToRegex);
    const excludes = (Array.isArray(rule.excludeGlobs) ? rule.excludeGlobs : []).map(globToRegex);
    const re = new RegExp(rule.pattern, String(rule.flags ?? "").replace(/g/g, ""));
    const matchedFiles = allFiles.filter((f) => globs.some((g) => g.test(f)) && !excludes.some((x) => x.test(f)));
    for (const rel of matchedFiles) {
      let content = "";
      try { content = readFileSync(join(root, rel), "utf8"); } catch { continue; }
      const hit = re.test(content);
      if (rule.kind === "forbid_regex" && hit) violations.push({ ruleId: rule.id, file: rel, message: rule.message || `금지 패턴(${rule.pattern}) 발견` });
      if (rule.kind === "require_regex" && !hit) violations.push({ ruleId: rule.id, file: rel, message: rule.message || `필수 패턴(${rule.pattern}) 누락` });
    }
  }
  return { passed: violations.length === 0, totalRules: rules.length, violations };
}

function shellQuote(arg) {
  return /^[a-zA-Z0-9._\/-]+$/.test(arg) ? arg : `'${String(arg).replace(/'/g, "'\\''")}'`;
}

export function buildFastVerifyCommand(verifyCmd, matchedTests = [], repoRoot = "") {
  const cmd = String(verifyCmd ?? "").trim();
  const tests = (Array.isArray(matchedTests) ? matchedTests : []).map((t) => String(t ?? "").trim().replace(/\\/g, "/")).filter(Boolean);
  if (!cmd || !tests.length) return null;
  if (/[|;<>`]|\$\(/.test(cmd)) return null;
  const quoted = tests.map(shellQuote).join(" ");
  if (/\bnode\s+test\/tiers\.mjs\b/i.test(cmd) || /\bnode\s+--test\b/i.test(cmd)) {
    const prefix = /^\s*((?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*)/.exec(cmd)?.[1] ?? "";
    return `${prefix}node --test ${quoted}`.trim();
  }
  if (/\b(?:vitest|jest|pytest)\b/i.test(cmd)) {
    const runner = /\b(vitest|jest|pytest)\b/i.exec(cmd)[1];
    return runner === "pytest" ? `pytest ${quoted}` : `npx ${runner} run ${quoted}`;
  }
  if (repoRoot && /\bnpm\s+test\b/i.test(cmd) && tests.every((t) => t.endsWith(".mjs") || t.endsWith(".js"))) {
    return `node --test ${quoted}`;
  }
  return null;
}

export function resolveNarrowedNativeCommands(commands = [], matchedTests = [], repoRoot = "") {
  const list = (Array.isArray(commands) ? commands : [commands]).map((c) => String(c ?? "").trim()).filter(Boolean);
  if (!list.length || !matchedTests?.length) return null;
  const out = [];
  for (const c of list) {
    const segs = c.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
    const narrowedSegs = [];
    let anyNarrowed = false;
    for (const s of segs) {
      if (/^cd\s+/i.test(s)) { narrowedSegs.push(s); continue; }
      const fast = buildFastVerifyCommand(s, matchedTests, repoRoot);
      if (fast) { narrowedSegs.push(fast); anyNarrowed = true; }
      else return null;
    }
    if (!anyNarrowed) return null;
    out.push(narrowedSegs.join(" && "));
  }
  return [...new Set(out)];
}

export async function runVerifyCommand(cwd, command, { timeoutMs = 120_000, env = process.env, signal = null } = {}) {
  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  const started = Date.now();
  const res = await runSubprocessAsync("sh", ["-c", String(command)], { cwd: resolve(cwd), env: childEnv, timeout: timeoutMs, signal });
  return {
    ok: !res.error && !res.signal && res.status === 0,
    exitCode: res.status ?? 1,
    timedOut: Boolean(res.timedOut),
    durationMs: Date.now() - started,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export async function evaluateCodeCandidate({ cwd, verifyCmd, baseRef = "", dataDir, env = process.env, signal = null } = {}) {
  const rules = runDeclarativeRules(cwd);
  if (!rules.passed) return { passed: false, stage: "declarative_rules", rules, verify: null, native: null };
  const verify = await runVerifyCommand(cwd, verifyCmd, { env, signal });
  if (!verify.ok) return { passed: false, stage: "verify_cmd", rules, verify, native: null };
  const native = await runNativeVerifyAsync({ cwd, commands: [verifyCmd], baseRef, dataDir, env, signal });
  if (!native.skipped && !native.passed) return { passed: false, stage: "native_verify", rules, verify, native };
  return { passed: true, stage: "passed", rules, verify, native };
}
