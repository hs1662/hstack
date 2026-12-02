// 계층 2 거버넌스: 단일 정본 트랜스크립트 팩트 원장, 선언적 명령 분류기, Git 원장, 설정 로더
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  normalizeRelPath, readJsonSafe, resolveGitRootFast, runGit, safeParseJson,
} from "../core/io.mjs";
import {
  ALL_HSTACK_MCP_TOOLS, computeEffectiveContextTokens, computeUncachedInputTokens,
  CONFIG_DIR_NAME, CONFIG_FILE_NAME, DEFAULT_CONFIG, isExemptDocOrAssetPath,
  LEGACY_CONFIG_PATHS, MARKERS, READ_TOOL_NAMES, RESERVED_KEYS, SHELL_TOOL_NAMES,
  SUBAGENT_TOOL_NAMES, VERIFICATION_TOOL_NAMES, WRITE_TOOL_NAMES,
} from "./constants.mjs";
import {
  extractFilePathsFromToolArgs, findSubagentPrompt, findSubagentType,
  normalizeToolName, parseClaudeTranscript,
} from "../host/host.mjs";
const VERIFY_CMD_RE = /\b(node\s+--test|npm\s+(?:run\s+)?(?:test|lint|check|typecheck|build)|pnpm\s+(?:run\s+)?(?:test|lint|check|typecheck|build)|yarn\s+(?:test|lint|check|typecheck|build)|pytest|vitest|jest|mocha|cargo\s+(?:test|check|clippy|build)|go\s+(?:test|vet|build)|tsc\b|eslint\b|ruff\b|mypy\b|flake8\b|phpunit|rspec|gradle\s+test|mvn\s+test|make\s+(?:test|check)|tiers\.mjs)\b/i;
const STRICT_READONLY_SHELL_RE = /^\s*(?:git\s+(?:status|diff|log|show|branch|rev-parse|ls-files|remote|tag|describe|blame|grep|shortlog)\b|ls\b|cat\b|head\b|tail\b|wc\b|stat\b|file\b|pwd\b|which\b|env\b|printenv\b|id\b|whoami\b|uname\b|rg\b|grep\b|find\b|du\b|df\b|ps\b|ss\b|systemctl\s+(?:status|is-active|list-units|list-unit-files)\b|journalctl\b|node\s+-v\b|node\s+--version\b)/i;
const SHELL_WRITE_HAZARD_RE = /(?:[\r\n]|\$\(|`|[()]|>>?|\btee\b|\bsed\s+-i|\bperl\s+-[a-z]*i|\brm\b|\bmv\b|\bcp\b|\bchmod\b|\bchown\b|\bmkdir\b|\btouch\b|\bln\b|\bdd\b|\binstall\b|\btruncate\b|\bfind\b[^|;&]*-(?:exec|execdir|delete|ok)\b|\b(?:curl|wget|eval)\b|\bgit\s+(?:add|commit|push|checkout|switch|reset|clean|rm|mv|apply|merge|rebase|cherry-pick|stash)\b|\bpython3?\s+-c\b|\bnode\s+-e\b|<<['"]?\w)/i;
const SHELL_CHAIN_RE = /&&|\|\||;|\|/;
export function classifyCommand(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return "other";
  const s = cmd.trim();
  const parts = s.split(SHELL_CHAIN_RE).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return "other";
  if (parts.some((p) => SHELL_WRITE_HAZARD_RE.test(p))) return "mutation";
  if (parts.some((p) => VERIFY_CMD_RE.test(p)) && parts.every((p) => VERIFY_CMD_RE.test(p) || STRICT_READONLY_SHELL_RE.test(p))) {
    return "verification";
  }
  if (isStrictlyReadOnlyShell(s)) return "readonly";
  return "mutation";
}
export function isStrictlyReadOnlyShell(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  const parts = cmd.split(SHELL_CHAIN_RE).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return false;
  return parts.every((p) => STRICT_READONLY_SHELL_RE.test(p) && !SHELL_WRITE_HAZARD_RE.test(p));
}
export function loadProjectConfig(cwd = process.cwd()) {
  const root = resolveGitRootFast(cwd) || resolve(cwd);
  const candidates = [
    join(root, CONFIG_DIR_NAME, CONFIG_FILE_NAME),
    ...LEGACY_CONFIG_PATHS.map((p) => join(root, p)),
  ];
  for (const p of candidates) {
    const raw = readJsonSafe(p, null);
    if (raw && typeof raw === "object") return { ...DEFAULT_CONFIG, ...raw, _configPath: p };
  }
  return { ...DEFAULT_CONFIG, _configPath: null };
}
export function readGitLedger(cwd = process.cwd()) {
  const root = resolveGitRootFast(cwd);
  if (!root) {
    return { available: false, gitRoot: null, branch: "", head: "", modifiedFiles: [], untrackedFiles: [], allDirtyFiles: [], diffStatLines: 0 };
  }
  const st = runGit(root, ["status", "--porcelain=v1", "-uall"]);
  const br = runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const hd = runGit(root, ["rev-parse", "--short", "HEAD"]);
  const modified = [], untracked = [];
  if (st.ok) {
    for (const line of st.stdout.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const xy = line.slice(0, 2);
      const rawPath = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
      const rel = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop() : rawPath;
      if (!rel) continue;
      if (xy === "??") untracked.push(rel);
      else modified.push(rel);
    }
  }
  const ns = runGit(root, ["diff", "--numstat"]);
  let diffStatLines = 0;
  if (ns.ok) {
    for (const line of ns.stdout.split(/\r?\n/)) {
      const [a, d] = line.split("\t");
      const an = Number(a), dn = Number(d);
      if (Number.isFinite(an)) diffStatLines += an;
      if (Number.isFinite(dn)) diffStatLines += dn;
    }
  }
  const allDirtyFiles = [...new Set([...modified, ...untracked])];
  return {
    available: true, gitRoot: root, branch: br.ok ? br.stdout.trim() : "",
    head: hd.ok ? hd.stdout.trim() : "", modifiedFiles: modified, untrackedFiles: untracked,
    allDirtyFiles, diffStatLines,
  };
}
export function snapshotWorkingTree(cwd = process.cwd()) {
  const git = readGitLedger(cwd);
  return { gitRoot: git.gitRoot, files: git.allDirtyFiles, head: git.head, branch: git.branch };
}
export function detectTestInfrastructure(cwd = process.cwd()) {
  const root = resolveGitRootFast(cwd) || resolve(cwd);
  const pkg = readJsonSafe(join(root, "package.json"), null);
  const hasPkgTest = Boolean(pkg?.scripts?.test && !/no test specified/i.test(pkg.scripts.test));
  const hasTestDir = existsSync(join(root, "test")) || existsSync(join(root, "tests")) || existsSync(join(root, "__tests__"));
  const hasPytest = existsSync(join(root, "pytest.ini")) || existsSync(join(root, "pyproject.toml"));
  const hasCargo = existsSync(join(root, "Cargo.toml"));
  const hasGo = existsSync(join(root, "go.mod"));
  return {
    detected: hasPkgTest || hasTestDir || hasPytest || hasCargo || hasGo,
    runners: [
      ...(hasPkgTest ? ["npm test"] : []), ...(hasTestDir ? ["node --test"] : []),
      ...(hasPytest ? ["pytest"] : []), ...(hasCargo ? ["cargo test"] : []), ...(hasGo ? ["go test ./..."] : []),
    ],
  };
}
// Antigravity 이중 직렬화 도구 인자 1단계 언래핑 (예약어 키 제외)
function unwrapArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (RESERVED_KEYS.has(k)) continue;
    if (typeof v === "string" && v.length >= 2) {
      const first = v[0], last = v[v.length - 1];
      if ((first === "\"" && last === "\"") || (first === "[" && last === "]") || (first === "{" && last === "}")) {
        const parsed = safeParseJson(v, null);
        if (parsed !== null) {
          out[k] = parsed;
          continue;
        }
      }
    }
    out[k] = v;
  }
  return out;
}
const AGY_SUBAGENT_MSG_RE = /\[Message\][^\n]*?\bsender=([A-Za-z0-9-]{8,80})\b[^\n]*?\bcontent=([\s\S]*)$/;
const AGY_CREATED_CONVID_RE = /"conversationId"\s*:\s*"([^"]+)"/;
// Antigravity JSONL 트랜스크립트 정규화
function parseAgyTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let raw = "";
  try {
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size > 24 * 1024 * 1024) return { available: false, events: [] };
    raw = readFileSync(transcriptPath, "utf8");
  } catch { return null; }
  const events = [];
  let idx = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = safeParseJson(line, null);
    if (!row || typeof row !== "object") continue;
    const stepIndex = Number.isFinite(Number(row.step_index ?? row.stepIndex))
      ? Number(row.step_index ?? row.stepIndex) : idx;
    idx++;
    const type = String(row.type ?? "").toUpperCase();
    if (type === "USER_INPUT") {
      events.push({ type: "USER_INPUT", stepIndex, content: String(row.content ?? row.text ?? "") });
    } else if (type === "COMPACT_BOUNDARY") {
      events.push({ type: "COMPACT_BOUNDARY", stepIndex, postTokens: Number(row.postTokens ?? 0) });
    } else if (type === "PLANNER_RESPONSE") {
      const toolCalls = Array.isArray(row.toolCalls ?? row.tool_calls)
        ? (row.toolCalls ?? row.tool_calls).map((tc) => ({
            id: tc.id ?? tc.toolUseId ?? "", name: normalizeToolName(tc.name ?? tc.toolName ?? ""),
            args: unwrapArgs(tc.args ?? tc.arguments ?? tc.input ?? {}),
          })) : [];
      const u = row.usage ?? (row.input_tokens !== undefined || row.cache_read_tokens !== undefined || row.cache_creation_tokens !== undefined
        ? { input_tokens: row.input_tokens ?? 0, output_tokens: row.output_tokens ?? 0,
            cache_creation_tokens: row.cache_creation_tokens ?? row.cache_creation_input_tokens ?? 0,
            cache_read_tokens: row.cache_read_tokens ?? row.cache_read_input_tokens ?? 0 } : null);
      events.push({
        type: "PLANNER_RESPONSE", stepIndex, toolCalls,
        content: String(row.content ?? ""), thinking: String(row.thinking ?? ""), usage: u,
      });
    } else if (type === "TOOL_CALL") {
      events.push({
        type: "TOOL_CALL", stepIndex, id: row.id ?? row.toolUseId ?? "",
        name: normalizeToolName(row.name ?? row.toolName ?? ""), args: unwrapArgs(row.args ?? row.arguments ?? row.input ?? {}),
      });
    } else if (type === "SYSTEM_MESSAGE" && row.source === "SYSTEM") {
      const m = AGY_SUBAGENT_MSG_RE.exec(String(row.content ?? ""));
      if (m) {
        const senderId = m[1];
        const content = m[2].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, "");
        events.push({ type: "SUBAGENT_MESSAGE", stepIndex, senderId, content });
      }
    } else if (type === "TOOL_RESULT" || type === "GENERIC") {
      if (type === "GENERIC" && (row.source === "SYSTEM" || row.source === "SYSTEM_SDK")) continue;
      events.push({
        type: "TOOL_RESULT", stepIndex, toolUseId: row.toolUseId ?? row.tool_use_id ?? row.tool_call_id ?? "",
        toolName: normalizeToolName(row.toolName ?? row.name ?? ""),
        status: String(row.status ?? (row.error ? "ERROR" : "DONE")).toUpperCase(),
        content: String(row.content ?? row.output ?? ""), error: row.error ? String(row.error) : "",
      });
    }
  }
  return { available: events.length > 0, events };
}
export function loadTranscriptEvents(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string" || !existsSync(transcriptPath)) {
    return { available: false, events: [], host: "unknown" };
  }
  const claude = parseClaudeTranscript(transcriptPath);
  if (claude !== null) return { ...claude, host: "claude" };
  const agy = parseAgyTranscript(transcriptPath);
  if (agy !== null) return { ...agy, host: "antigravity" };
  return { available: false, events: [], host: "unknown" };
}
function createEmptyLedger(cwd) {
  return {
    available: false, cwd, host: "unknown",
    turnIndex: 0, lastUserStepIndex: null, lastUserPrompt: "",
    latestPlannerStepIndex: null, lastPlannerReply: "", lastPlannerThinking: "",
    latestUsage: null, latestEffectiveContextTokens: 0, latestUncachedInputTokens: 0,
    firstContextTokens: null, compactedAtStep: null, postCompactTokens: null,
    modifiedFiles: [], inspectedFiles: [], verificationCommands: [], failedCommands: [],
    turnCodeWrittenFiles: new Set(), seenToolUseIds: new Set(), activeSubagentCallIds: new Set(),
    lastWriteStepIndex: -1, lastVerifyStepIndex: -1, lastGateStepIndex: -1,
    lastGatePassed: false, gateDenialCount: 0, turnToolFailures: 0, turnVerifyFailures: 0,
    auditDispatched: false, auditVerdict: null,
    preflightDispatched: false, preflightVerdict: null, userVoteObserved: false,
    turnWorkerDispatched: false, turnWorkerCompleted: false,
    hamPlanCalled: false,
    totalEvents: 0,
  };
}
// 단일 정본 스캐너: 전체 스캔과 턴 리셋이 동일한 불변식을 유지 (P1-1: latestPlannerStepIndex 항상 일치)
export function readTurnLedger(transcriptPath, cwd = process.cwd()) {
  const base = createEmptyLedger(cwd);
  const loaded = loadTranscriptEvents(transcriptPath);
  if (!loaded.available) return base;
  base.available = true;
  base.host = loaded.host;
  base.totalEvents = loaded.events.length;
  const gitRoot = resolveGitRootFast(cwd) || resolve(cwd);
  const callById = new Map();
  const subagentLaunches = new Map();
  let pendingCalls = [];
  let modified = new Set(), inspected = new Set();
  const resetTurn = (stepIndex, prompt) => {
    base.turnIndex++;
    base.lastUserStepIndex = stepIndex;
    base.lastUserPrompt = prompt;
    base.latestPlannerStepIndex = null; // P1-1: 턴 리셋 시 반드시 null 초기화
    base.lastPlannerReply = "";
    base.lastPlannerThinking = "";
    modified = new Set();
    inspected = new Set();
    pendingCalls = [];
    base.verificationCommands = [];
    base.failedCommands = [];
    base.lastWriteStepIndex = -1;
    base.lastVerifyStepIndex = -1;
    base.lastGateStepIndex = -1;
    base.lastGatePassed = false;
    base.gateDenialCount = 0;
    base.turnToolFailures = 0;
    base.turnVerifyFailures = 0;
    base.auditDispatched = false;
    base.auditVerdict = null;
    base.preflightDispatched = false;
    base.preflightVerdict = null;
    base.userVoteObserved = false;
    base.turnWorkerDispatched = false;
    base.turnWorkerCompleted = false;
    base.activeSubagentCallIds = new Set();
    base.hamPlanCalled = false;
  };
  const isWorkerSubagent = (subType, subPrompt) =>
    /(?:^|:)hstack-worker$/i.test(subType) || subPrompt.includes(MARKERS.SUBAGENT_WORKER);
  const isAuditSubagent = (subType, subPrompt) =>
    /(?:^|:)hstack-auditor$/i.test(subType) || subPrompt.includes(MARKERS.SUBAGENT_AUDIT);
  const isPreflightSubagent = (subType, subPrompt) =>
    /(?:^|:)hstack-challenger$/i.test(subType) || subPrompt.includes(MARKERS.SUBAGENT_PREFLIGHT) || subPrompt.includes(MARKERS.SUBAGENT_AUTO_PREFLIGHT);
  const applySubagentOutcome = (subType, subPrompt, out, failed, strictRole = false) => {
    const canAudit = strictRole ? isAuditSubagent(subType, subPrompt) : (isAuditSubagent(subType, subPrompt) || (!subType && !subPrompt));
    const canPreflight = strictRole ? isPreflightSubagent(subType, subPrompt) : (isPreflightSubagent(subType, subPrompt) || (!subType && !subPrompt));
    if (canAudit) {
      if (out.includes(MARKERS.AUDIT_VERDICT_PASS)) base.auditVerdict = "pass";
      else if (out.includes(MARKERS.AUDIT_VERDICT_FAIL)) base.auditVerdict = "fail";
    }
    if (canPreflight) {
      if (out.includes(MARKERS.PREFLIGHT_VERDICT_PASS)) base.preflightVerdict = "pass";
      else if (out.includes(MARKERS.PREFLIGHT_VERDICT_CONDITIONAL)) base.preflightVerdict = "conditional";
      else if (out.includes(MARKERS.PREFLIGHT_VERDICT_REJECT)) base.preflightVerdict = "reject";
    }
    if (!failed && isWorkerSubagent(subType, subPrompt)) {
      base.turnWorkerCompleted = true;
    }
  };
  const recordToolCall = (tc, stepIndex) => {
    const name = normalizeToolName(tc.name);
    const args = tc.args ?? {};
    const rec = { id: tc.id || "", name, args, stepIndex };
    if (tc.id) { callById.set(tc.id, rec); base.seenToolUseIds.add(tc.id); }
    pendingCalls.push(rec);
    if (WRITE_TOOL_NAMES.has(name)) {
      for (const p of extractFilePathsFromToolArgs(name, args)) {
        const rel = normalizeRelPath(p, gitRoot);
        if (rel) modified.add(rel);
      }
      base.lastWriteStepIndex = stepIndex;
    } else if (READ_TOOL_NAMES.has(name)) {
      for (const p of extractFilePathsFromToolArgs(name, args)) {
        const rel = normalizeRelPath(p, gitRoot);
        if (rel) inspected.add(rel);
      }
    } else if (SUBAGENT_TOOL_NAMES.has(name)) {
      if (tc.id) base.activeSubagentCallIds.add(tc.id);
      const subType = findSubagentType(args);
      const subPrompt = findSubagentPrompt(args);
      if (isAuditSubagent(subType, subPrompt)) base.auditDispatched = true;
      if (isPreflightSubagent(subType, subPrompt)) base.preflightDispatched = true;
      if (isWorkerSubagent(subType, subPrompt)) base.turnWorkerDispatched = true;
    } else if (name === "mcp_hstack_gate_ham_plan" || name === "ham_plan") {
      base.hamPlanCalled = true;
    }
  };
  for (const ev of loaded.events) {
    if (ev.type === "COMPACT_BOUNDARY") {
      base.compactedAtStep = ev.stepIndex;
      base.postCompactTokens = ev.postTokens ?? 0;
      base.firstContextTokens = ev.postTokens ?? 0;
      base.latestEffectiveContextTokens = ev.postTokens ?? 0;
      base.latestUncachedInputTokens = ev.postTokens ?? 0;
      base.latestUsage = { input_tokens: ev.postTokens ?? 0, cache_creation_tokens: 0, cache_read_tokens: 0 };
      continue;
    }
    if (ev.type === "USER_INPUT") {
      resetTurn(ev.stepIndex, ev.content ?? "");
      continue;
    }
    if (ev.type === "PLANNER_RESPONSE") {
      base.latestPlannerStepIndex = ev.stepIndex;
      if (ev.content) base.lastPlannerReply = ev.content;
      if (ev.thinking) base.lastPlannerThinking = ev.thinking;
      if (ev.usage) {
        const eff = computeEffectiveContextTokens(ev.usage);
        const unc = computeUncachedInputTokens(ev.usage);
        if (eff > 0) {
          if (base.firstContextTokens === null) base.firstContextTokens = eff; // P1-3: 세션 시작 첫 플래너 토큰 고정
          base.latestUsage = ev.usage;
          base.latestEffectiveContextTokens = eff;
          base.latestUncachedInputTokens = unc;
        }
      }
      if ((ev.toolCalls?.length ?? 0) > 0) {
        pendingCalls = [];
        for (const tc of ev.toolCalls) recordToolCall(tc, ev.stepIndex);
      }
      continue;
    }
    if (ev.type === "TOOL_CALL") {
      recordToolCall(ev, ev.stepIndex);
      continue;
    }
    if (ev.type === "TOOL_RESULT") {
      let meta = ev.toolUseId ? callById.get(ev.toolUseId) : null;
      if (meta) {
        const idx = pendingCalls.indexOf(meta);
        if (idx >= 0) pendingCalls.splice(idx, 1);
      } else if (!ev.toolUseId && pendingCalls.length > 0) {
        if (ev.toolName) {
          const idx = pendingCalls.findIndex((c) => c.name === ev.toolName);
          meta = idx >= 0 ? pendingCalls.splice(idx, 1)[0] : null;
        } else {
          meta = pendingCalls.shift();
        }
      }
      const toolName = normalizeToolName(ev.toolName || meta?.name || "");
      const failed = ev.status === "ERROR" || Boolean(ev.error);
      const out = String(ev.content ?? "");
      if (failed && !/denied by pre-tool hook/i.test(ev.error ?? "")) base.turnToolFailures++;
      if (SHELL_TOOL_NAMES.has(toolName)) {
        const cmd = String(meta?.args?.CommandLine ?? meta?.args?.command ?? "");
        const kind = classifyCommand(cmd);
        if (kind === "verification") {
          if (!failed) {
            base.verificationCommands.push({ command: cmd, stepIndex: ev.stepIndex, outcome: "pass" });
            base.lastVerifyStepIndex = ev.stepIndex;
          } else {
            base.failedCommands.push({ command: cmd, stepIndex: ev.stepIndex });
            base.turnVerifyFailures++;
          }
        } else if (failed) {
          base.failedCommands.push({ command: cmd, stepIndex: ev.stepIndex });
        }
      } else if (VERIFICATION_TOOL_NAMES.has(toolName)) {
        base.lastGateStepIndex = ev.stepIndex;
        if (!failed && /"passed"\s*:\s*true|검증 통과|완료 검증 통과/i.test(out)) {
          base.lastGatePassed = true;
        } else {
          base.lastGatePassed = false;
          base.gateDenialCount++;
        }
      } else if (SUBAGENT_TOOL_NAMES.has(toolName)) {
        const resolvedId = ev.toolUseId || meta?.id;
        if (resolvedId) base.activeSubagentCallIds.delete(resolvedId);
        const subType = findSubagentType(meta?.args);
        const subPrompt = findSubagentPrompt(meta?.args);
        const convMatch = !failed && out.includes("Created the following subagent") ? AGY_CREATED_CONVID_RE.exec(out) : null;
        if (convMatch) {
          subagentLaunches.set(convMatch[1], { subType, subPrompt, turnIndex: base.turnIndex });
        } else {
          applySubagentOutcome(subType, subPrompt, out, failed, false);
        }
      } else if (toolName === "ask_question" && !failed && out.trim()) {
        base.userVoteObserved = true;
      }
      continue;
    }
    if (ev.type === "SUBAGENT_MESSAGE") {
      const launch = subagentLaunches.get(ev.senderId);
      if (launch && launch.turnIndex === base.turnIndex) {
        applySubagentOutcome(launch.subType, launch.subPrompt, String(ev.content ?? ""), false, true);
      }
    }
  }
  base.modifiedFiles = [...modified];
  base.inspectedFiles = [...inspected];
  base.hasActiveSubagent = base.activeSubagentCallIds.size > 0;
  base.turnCodeWrittenFiles = new Set(base.modifiedFiles.filter((f) => !isExemptDocOrAssetPath(f)));
  base.hasNonExemptWrite = base.turnCodeWrittenFiles.size > 0;
  return base;
}
export function scanFirstContextTokens(transcriptPath) {
  const loaded = loadTranscriptEvents(transcriptPath);
  if (!loaded.available) return null;
  let first = null;
  for (const ev of loaded.events) {
    if (ev.type === "COMPACT_BOUNDARY") {
      first = ev.postTokens ?? 0;
    } else if (ev.type === "PLANNER_RESPONSE" && ev.usage) {
      const eff = computeEffectiveContextTokens(ev.usage);
      if (eff > 0 && first === null) first = eff;
    }
  }
  return first;
}
export function readLatestTranscriptContext(transcriptPath) {
  const loaded = loadTranscriptEvents(transcriptPath);
  if (!loaded.available) return null;
  let first = null, latestEff = 0, latestUnc = 0, latestUsage = null, compacted = false, latestStep = null;
  for (const ev of loaded.events) {
    if (ev.type === "COMPACT_BOUNDARY") {
      compacted = true;
      first = ev.postTokens ?? 0;
      latestEff = ev.postTokens ?? 0;
      latestUnc = ev.postTokens ?? 0;
      latestUsage = { input_tokens: ev.postTokens ?? 0, cache_creation_tokens: 0, cache_read_tokens: 0 };
      latestStep = ev.stepIndex;
    } else if (ev.type === "PLANNER_RESPONSE" && ev.usage) {
      const eff = computeEffectiveContextTokens(ev.usage);
      if (eff > 0) {
        if (first === null) first = eff;
        latestEff = eff;
        latestUnc = computeUncachedInputTokens(ev.usage);
        latestUsage = ev.usage;
        latestStep = ev.stepIndex;
      }
    }
  }
  return latestStep === null ? null : {
    firstContextTokens: first, effectiveContextTokens: latestEff, uncachedInputTokens: latestUnc,
    usage: latestUsage, compacted, latestStepIndex: latestStep,
  };
}
