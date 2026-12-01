#!/usr/bin/env node

import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { appendAuditRecord } from "./governance/audit-log.mjs";
import { readGovernanceConfig, resolveAutonomyMode, resolveAutonomyThresholds, resolveCrossAudit } from "./governance/config.mjs";
import {
  AUDITOR_AGENT_NAME,
  AUDITOR_ROLE_LABEL,
  AUDITOR_SESSION_MARKER,
  CHALLENGER_AGENT_NAME,
  CHALLENGER_ROLE_LABEL,
  CHALLENGER_SESSION_MARKER,
  CROSS_AUDIT_COMMANDS,
  CROSS_AUDIT_KEY,
  EXEC_TOOL_NAMES,
  FORCED_WORKER_DELEGATION_DENY_REASON,
  HAM_TOOL_NAME,
  HANDOFF_TOOL_NAME,
  MCP_VERIFICATION_TOOL_NAMES,
  PENDING_CHALLENGER_DENY_REASON,
  READ_ONLY_ROLE_WRITE_DENY_REASON,
  RETHINK_UNVOTED_DENY_REASON,
  SUBAGENT_TOOL_NAME,
  WORKER_AGENT_NAME,
  WORKER_ROLE_LABEL,
  WORKER_SESSION_MARKER,
  WRITE_TOOL_NAMES,
  isExemptDocOrAssetPath,
  buildCircuitBreakerDenyReason,
} from "./governance/constants.mjs";
import { detectDestructiveEdit, normalizeWriteOperations } from "./governance/destructive-edit.mjs";
import { analyzeDominatorCircuitBreaker } from "./v1/semantic-scope.mjs";
import {
  extractToolPaths,
  leavesDetachedShellWork,
  normalizeWorkspacePath,
  readGitLedger,
  readSessionRole,
  readTurnLedger,
  resolveGitRootFast,
} from "./governance/fact-ledger.mjs";
import {
  claimAutonomyTurnFlag,
  hasAutonomyTurnFlag,
  isStrictlyReadOnlyShell,
  readSessionState,
  resolveEffectiveConversationKey,
  saveAutoCheckpoint,
} from "./governance/handoff-store.mjs";
import { recordShellTreeBefore, recordShellTreeSkip, recordShellTreeWrite, shellCallLeavesRootAlone } from "./governance/shell-tree.mjs";
import { appendRun, latestPlan, readPlan } from "./ham/runs.mjs";
import {
  isDirectExecution,
  parseHookPayload,
  pickPreferredTranscriptPath,
  resolvePluginDataDir,
  runHookCli,
} from "./hook-io.mjs";
import { queryPersistentImmuneBoost, recordPersistentAntigen } from "./v1/antigen-store.mjs";

const HSTACK_MCP_TOOL_RE = /^mcp_hstack_.*$/;
const GATE_TOOL_SUMMARY = "증거 기반 완료 검증 실행";
const HANDOFF_TOOL_SUMMARY = "팩트 증류 컨텍스트 핸드오프 처리";
const HAM_TOOL_SUMMARY = "작업 분해와 티어 판정";
const MAX_EXISTING_READ_BYTES = 2 * 1024 * 1024;
const CHALLENGER_GUIDANCE_LINE =
  "위 작업 경로의 실제 파일과 호출 관계를 직접 읽고 사용자의 유도 전제에 동조하지 않은 채 근거(`파일:줄`) 기반 반론과 지정 판정 태그로만 보고하라.";
const INJECTED_TAIL_LINE_RE =
  /^(?:작업 경로:|세션 기록 경로:|현재 턴 시작 스텝:|-\s*작업 디렉터리:|위 작업 경로의 실제 파일과 호출 관계를 직접 읽고)/;

function classifyManagedAgent(rawTypeName) {
  if (typeof rawTypeName !== "string") {
    return null;
  }
  const normalized = rawTypeName.trim();
  if (normalized === AUDITOR_AGENT_NAME || normalized === `hstack:${AUDITOR_AGENT_NAME}`) {
    return "auditor";
  }
  if (normalized === CHALLENGER_AGENT_NAME || normalized === `hstack:${CHALLENGER_AGENT_NAME}`) {
    return "challenger";
  }
  if (normalized === WORKER_AGENT_NAME || normalized === `hstack:${WORKER_AGENT_NAME}`) {
    return "worker";
  }
  return null;
}

const ROLE_MARKER_LINES = new Set([AUDITOR_SESSION_MARKER, CHALLENGER_SESSION_MARKER, WORKER_SESSION_MARKER]);

function isForgeableLine(line) {
  const trimmed = line.trim();
  return ROLE_MARKER_LINES.has(trimmed) || INJECTED_TAIL_LINE_RE.test(trimmed);
}

function hasRoleMarkerLine(promptText) {
  return typeof promptText === "string" && promptText.split(/\r?\n/).some((line) => ROLE_MARKER_LINES.has(line.trim()));
}

// Model-written role markers and injected-context lines are never trusted; only this hook writes them.
function stripForgeableLines(promptText) {
  if (typeof promptText !== "string") {
    return "";
  }
  return promptText
    .split(/\r?\n/)
    .filter((line) => !isForgeableLine(line))
    .join("\n")
    .trimEnd();
}

function buildInjectedPrompt(kind, existingPrompt, { cwd, transcriptPath, turnStartStepIndex }) {
  const base = stripForgeableLines(existingPrompt);
  const marker =
    kind === "auditor"
      ? AUDITOR_SESSION_MARKER
      : kind === "challenger"
        ? CHALLENGER_SESSION_MARKER
        : WORKER_SESSION_MARKER;
  const lines = [marker, `작업 경로: \`${cwd}\``];
  if (kind === "auditor" || kind === "challenger") {
    if (transcriptPath) {
      lines.push(`세션 기록 경로: \`${transcriptPath}\``);
    }
    if (typeof turnStartStepIndex === "number" && Number.isFinite(turnStartStepIndex)) {
      lines.push(`현재 턴 시작 스텝: \`${turnStartStepIndex}\``);
    }
  }
  if (kind === "challenger") {
    lines.push(CHALLENGER_GUIDANCE_LINE);
  }
  const block = lines.join("\n");
  return base.length === 0 ? block : `${base}\n\n${block}`;
}

function resolveTurnStartStepIndex(transcriptPath, cwd) {
  if (!transcriptPath) {
    return 0;
  }
  try {
    const ledger = readTurnLedger(transcriptPath, cwd, "");
    return ledger.transcriptAvailable ? ledger.turnStartStepIndex : 0;
  } catch {
    return 0;
  }
}

function rewriteSubagentEntry(entry, { cwd, transcriptPath, getTurnStart }) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { matched: false, value: entry };
  }
  const kind = classifyManagedAgent(entry.TypeName ?? entry.typeName ?? entry.type_name);
  if (!kind) {
    const forgedKeys = ["Prompt", "prompt"].filter((key) => hasRoleMarkerLine(entry[key]));
    if (forgedKeys.length === 0) {
      return { matched: false, value: entry };
    }
    const value = { ...entry };
    for (const key of forgedKeys) {
      value[key] = stripForgeableLines(entry[key]);
    }
    return { matched: true, value };
  }
  const roleLabel =
    kind === "auditor"
      ? AUDITOR_ROLE_LABEL
      : kind === "challenger"
        ? CHALLENGER_ROLE_LABEL
        : WORKER_ROLE_LABEL;
  const promptKey = "Prompt" in entry || !("prompt" in entry) ? "Prompt" : "prompt";
  const roleKey = "Role" in entry || !("role" in entry) ? "Role" : "role";
  return {
    matched: true,
    value: {
      ...entry,
      [roleKey]: roleLabel,
      [promptKey]: buildInjectedPrompt(kind, entry[promptKey], {
        cwd,
        transcriptPath,
        turnStartStepIndex: kind === "auditor" || kind === "challenger" ? getTurnStart() : null,
      }),
    },
  };
}

function handleSubagentPreTool(toolCall, { cwd, transcriptPath }) {
  const args = toolCall.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args) ? toolCall.args : null;
  if (!args) {
    return { decision: "allow" };
  }

  let turnStartCache = null;
  const getTurnStart = () => {
    if (turnStartCache === null) {
      turnStartCache = resolveTurnStartStepIndex(transcriptPath, cwd);
    }
    return turnStartCache;
  };

  const arrayKey = Array.isArray(args.Subagents) ? "Subagents" : Array.isArray(args.subagents) ? "subagents" : "";
  if (arrayKey) {
    let matchedAny = false;
    const rewritten = args[arrayKey].map((entry) => {
      const res = rewriteSubagentEntry(entry, { cwd, transcriptPath, getTurnStart });
      if (res.matched) {
        matchedAny = true;
      }
      return res.value;
    });
    if (!matchedAny) {
      return { decision: "allow" };
    }
    return {
      decision: "allow",
      overwrite: {
        [arrayKey]: rewritten,
      },
    };
  }

  const singleRes = rewriteSubagentEntry(args, { cwd, transcriptPath, getTurnStart });
  if (!singleRes.matched) {
    return { decision: "allow" };
  }

  const overwrite = {};
  for (const key of ["Role", "role", "Prompt", "prompt"]) {
    if (singleRes.value[key] !== args[key]) {
      overwrite[key] = singleRes.value[key];
    }
  }
  return { decision: "allow", overwrite };
}

function readBoundedFileHead(absPath) {
  let fd = null;
  try {
    fd = openSync(absPath, "r");
    const size = fstatSync(fd).size;
    const toRead = Math.min(size, MAX_EXISTING_READ_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buf.subarray(0, offset).toString("utf8");
    const avgLineCount = size > offset && offset > 0
      ? Math.ceil((text.split("\n").length / offset) * size)
      : text.split("\n").length;
    return { content: text, lineCount: avgLineCount };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}

function readExistingContentsMap(toolName, toolInput, cwd, gitRoot, readTextFile) {
  const ops = normalizeWriteOperations(toolName, toolInput, cwd, gitRoot);
  const contents = new Map();
  for (const op of ops) {
    const base = op.baseCwd || cwd || process.cwd();
    const candidateAbs = op.rawPath ? resolve(base, op.rawPath) : resolve(base, op.targetPath);
    let effectivePath = op.targetPath;
    try {
      if (existsSync(candidateAbs)) {
        const realAbs = realpathSync(candidateAbs);
        const normReal = normalizeWorkspacePath(realAbs, cwd, gitRoot);
        if (normReal) {
          effectivePath = normReal;
        }
      }
    } catch {
    }
    try {
      if (typeof readTextFile === "function") {
        const text = readTextFile(candidateAbs);
        contents.set(op.targetPath, typeof text === "string" ? { content: text, effectivePath } : null);
      } else if (existsSync(candidateAbs)) {
        const headInfo = readBoundedFileHead(candidateAbs);
        contents.set(op.targetPath, { content: headInfo.content, lineCount: headInfo.lineCount, effectivePath });
      } else {
        contents.set(op.targetPath, null);
      }
    } catch {
      contents.set(op.targetPath, null);
    }
  }
  return contents;
}

function analyzeChallengerState(ledger) {
  const allChallenges = Array.isArray(ledger?.turnPreflightChallenges) ? ledger.turnPreflightChallenges : [];
  const completed = allChallenges.filter(
    (entry) => typeof entry?.completedStepIndex === "number" && entry.completedStepIndex >= 0,
  );
  const pendingAsync = Number.isFinite(ledger?.pendingAsyncChallenges) ? ledger.pendingAsyncChallenges : 0;
  if (completed.length === 0) {
    return { completed, unvotedRethink: false, hasValidVerdict: false, pendingAsync };
  }
  const votes = Array.isArray(ledger?.turnUserVotes) ? ledger.turnUserVotes : [];
  const hasVoteAfter = (challenge) =>
    votes.some(
      (vote) =>
        vote &&
        vote.answered === true &&
        vote.errored !== true &&
        typeof vote.completedStepIndex === "number" &&
        vote.completedStepIndex > challenge.completedStepIndex,
    );
  const unvotedRethink = completed.some((ch) => ch.verdict === "RETHINK" && !hasVoteAfter(ch));
  const hasValidVerdict = completed.some(
    (ch) => ch.verdict === "PROCEED" || ch.verdict === "CONDITIONAL" || ch.verdict === "RETHINK",
  );
  return { completed, unvotedRethink, hasValidVerdict, pendingAsync };
}

// The role alone needs only the transcript header, so a run_command or an off-mode write stays O(header).
function resolveSessionRole(transcriptPath, options) {
  if (options?.ledger) {
    return options.ledger.transcriptAvailable ? options.ledger.sessionRole : "unknown";
  }
  return readSessionRole(transcriptPath);
}

function handleWriteToolCircuitBreaker(toolCall, { cwd, transcriptPath, conversationId, options }) {
  const dataDir = options?.dataDir ?? resolvePluginDataDir();
  const sessionRole = resolveSessionRole(transcriptPath, options);
  if (sessionRole === "auditor" || sessionRole === "challenger" || sessionRole === "unknown") {
    return { decision: "deny", reason: READ_ONLY_ROLE_WRITE_DENY_REASON };
  }
  if (sessionRole !== "main") {
    return { decision: "allow" };
  }

  const governanceConfig = options?.governanceConfig ?? readGovernanceConfig(dataDir);
  const autonomyMode = resolveAutonomyMode(dataDir, governanceConfig);
  if (autonomyMode !== "smart") {
    return { decision: "allow" };
  }

  const gitRoot = options?.gitRoot ?? resolveGitRootFast(cwd);
  const ledger = options?.ledger ?? (transcriptPath ? readTurnLedger(transcriptPath, cwd, gitRoot) : null);
  const turnStartStepIndex = ledger?.transcriptAvailable ? ledger.turnStartStepIndex : 0;
  const { hasValidVerdict, unvotedRethink, pendingAsync } = analyzeChallengerState(ledger);

  if (unvotedRethink) {
    if (options?.skipAuditLog !== true) {
      appendAuditRecord(
        {
          ts: new Date().toISOString(),
          event: "autonomy_event",
          eventType: "autonomy_event",
          kind: "circuit_breaker",
          subkind: "rethink_unvoted_block",
          conversationId,
          turnStartStepIndex,
          toolName: toolCall.name,
          reasons: ["rethink_unvoted"],
        },
        dataDir,
      );
    }
    return {
      decision: "deny",
      reason: RETHINK_UNVOTED_DENY_REASON,
    };
  }

  if (pendingAsync > 0) {
    return {
      decision: "deny",
      reason: PENDING_CHALLENGER_DENY_REASON,
    };
  }

  if (hasValidVerdict) {
    return { decision: "allow" };
  }

  const effectiveCid = resolveEffectiveConversationKey(conversationId, cwd);
  const turnKey = `${effectiveCid}:${turnStartStepIndex}`;

  // When realtime thrashing already fired in this turn and no worker has been dispatched yet,
  // enforce autonomous delegation to hstack-worker on non-exempt code edits (once per turn to avoid deadlock).
  if (
    !ledger?.turnWorkerDispatched &&
    !ledger?.turnWorkerCompleted &&
    !readPlan(dataDir, effectiveCid, turnStartStepIndex) &&
    hasAutonomyTurnFlag({ conversationId: effectiveCid, flagName: "autoHandoffTurns", turnKey, dataDir })
  ) {
    const candidateOps = normalizeWriteOperations(toolCall.name, toolCall.args, cwd, gitRoot);
    const hasNonExemptWrite = candidateOps.some((op) => op.targetPath && !isExemptDocOrAssetPath(op.targetPath));
    if (hasNonExemptWrite) {
      const claimedEnforce = claimAutonomyTurnFlag({
        conversationId: effectiveCid,
        flagName: "forcedWorkerDelegationTurns",
        turnKey,
        dataDir,
      });
      if (claimedEnforce === true) {
        if (cwd) {
          try {
            saveAutoCheckpoint({
              ledger,
              gitLedger: readGitLedger(cwd),
              cwd,
              conversationId,
              sessionState: conversationId ? readSessionState(conversationId, dataDir) : null,
              dataDir,
            });
          } catch {
          }
        }
        if (options?.skipAuditLog !== true) {
          appendAuditRecord(
            {
              ts: new Date().toISOString(),
              event: "autonomy_event",
              eventType: "autonomy_event",
              kind: "forced_worker_delegation",
              conversationId: effectiveCid,
              turnStartStepIndex,
              toolName: toolCall.name,
            },
            dataDir,
          );
        }
        return {
          decision: "deny",
          reason: FORCED_WORKER_DELEGATION_DENY_REASON,
        };
      }
    }
  }

  const baseThresholds = resolveAutonomyThresholds(dataDir, governanceConfig);
  const existingContentsByPath =
    options?.existingContentsByPath ??
    readExistingContentsMap(toolCall.name, toolCall.args, cwd, gitRoot, options?.readTextFile);

  let thresholds = baseThresholds;
  if (options?.skipAntigenStore !== true && cwd) {
    const writePaths = normalizeWriteOperations(toolCall.name, toolCall.args, cwd, gitRoot).map((op) => {
      const info = existingContentsByPath instanceof Map ? existingContentsByPath.get(op.targetPath) : null;
      return (info && typeof info === "object" && typeof info.effectivePath === "string" && info.effectivePath) || op.targetPath;
    });
    if (writePaths.length > 0) {
      try {
        const immune = queryPersistentImmuneBoost({ cwd, gitRoot, dataDir, paths: writePaths });
        if (immune.escalate) {
          thresholds = {
            ...baseThresholds,
            destructiveDeleteLines: Math.max(10, Math.floor(baseThresholds.destructiveDeleteLines / 2)),
          };
        }
      } catch {
      }
    }
  }

  let inspection = detectDestructiveEdit({
    toolName: toolCall.name,
    toolInput: toolCall.args,
    cwd,
    gitRoot,
    existingContentsByPath,
    config: governanceConfig,
    thresholds,
  });

  if (!inspection.destructive) {
    const ops = normalizeWriteOperations(toolCall.name, toolCall.args, cwd, gitRoot);
    for (const op of ops) {
      const info = existingContentsByPath instanceof Map ? existingContentsByPath.get(op.targetPath) : null;
      const effectivePath = (info && typeof info === "object" && typeof info.effectivePath === "string" && info.effectivePath) || op.targetPath;
      if (!/\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i.test(effectivePath)) continue;
      const baseline = typeof info === "string" ? info : info && typeof info === "object" && typeof info.content === "string" ? info.content : "";
      if (!baseline) continue;
      let proposed = "";
      if (op.isFullOverwrite) {
        proposed = typeof op.fullContent === "string" ? op.fullContent : "";
      } else if (op.isAppend) {
        proposed = baseline + (typeof op.fullContent === "string" ? op.fullContent : "");
      } else if (Array.isArray(op.hunks) && op.hunks.length > 0) {
        proposed = baseline;
        for (const h of op.hunks) {
          if (typeof h.oldText === "string" && h.oldText.length > 0 && proposed.includes(h.oldText)) {
            const rep = typeof h.newText === "string" ? h.newText : "";
            proposed = h.replaceAll ? proposed.replaceAll(h.oldText, rep) : proposed.replace(h.oldText, rep);
          }
        }
      }
      if (!proposed || proposed === baseline) continue;
      try {
        const dom = analyzeDominatorCircuitBreaker({
          targetPath: effectivePath,
          baselineContent: baseline,
          proposedContent: proposed,
          deleteLinesThreshold: thresholds.destructiveDeleteLines,
        });
        const domViolations = Array.isArray(dom.violations)
          ? dom.violations.filter((v) => v?.kind !== "cumulative_sensitive_mass_delete")
          : [];
        if (dom.blocked && domViolations.length > 0) {
          const domGuards = [...new Set(domViolations.map((v) => v.guard || v.kind).filter(Boolean))];
          inspection = {
            destructive: true,
            targetPath: effectivePath,
            reasons: [...new Set(["dominator_bypass", ...domViolations.map((v) => v.kind).filter(Boolean)])],
            deletedLines: Math.max(0, baseline.split("\n").length - proposed.split("\n").length),
            removedPrimitives: domGuards,
          };
          break;
        }
      } catch {
      }
    }
  }

  if (!inspection.destructive) {
    return { decision: "allow" };
  }

  if (options?.skipAntigenStore !== true && cwd) {
    const sigs =
      inspection.removedPrimitives.length > 0
        ? inspection.removedPrimitives.map((p) => `circuit_breaker:${p}`)
        : inspection.reasons.map((r) => `circuit_breaker:${r}`);
    for (const sig of sigs) {
      recordPersistentAntigen({
        cwd,
        gitRoot,
        dataDir,
        path: inspection.targetPath || "*",
        signature: sig,
        severity: 1.2,
      });
    }
  }

  // Deduplicate audit log emission per turn while keeping the circuit breaker persistently enforced
  // until a verified challenger verdict or user vote unlocks the turn (TLA+ CircuitBreakerEnforced).
  const claimed = claimAutonomyTurnFlag({
    conversationId: effectiveCid,
    flagName: "circuitBreakerTurns",
    turnKey,
    dataDir,
  });

  if (options?.skipAuditLog !== true && claimed !== false) {
    appendAuditRecord(
      {
        ts: new Date().toISOString(),
        event: "autonomy_event",
        eventType: "autonomy_event",
        kind: "circuit_breaker",
        ...(claimed === null ? { subkind: "lock_contended_fail_closed" } : {}),
        conversationId: effectiveCid,
        turnStartStepIndex,
        toolName: toolCall.name,
        targetPath: inspection.targetPath,
        reasons: inspection.reasons,
        deletedLines: inspection.deletedLines,
        removedPrimitives: inspection.removedPrimitives,
      },
      dataDir,
    );
  }

  return {
    decision: "deny",
    reason: buildCircuitBreakerDenyReason(inspection),
  };
}

// Feeds the ham receipt: a shell call whose command line equals a planned oracle is a measurement,
// any other write is a write. Recording never changes the decision.
function recordHamRun(toolCall, { payload, cwd, conversationId, options, result }) {
  if (result.decision === "deny" || !cwd) return;
  try {
    const dataDir = options?.dataDir ?? resolvePluginDataDir();
    const conversationKey = resolveEffectiveConversationKey(conversationId, cwd);
    const plan = latestPlan(dataDir, conversationKey);
    if (!plan?.root) return;
    const args = toolCall.args ?? {};
    if (WRITE_TOOL_NAMES.has(toolCall.name)) {
      const paths = extractToolPaths(toolCall, cwd, plan.root).writePaths.filter((path) => !isExemptDocOrAssetPath(path));
      if (paths.length > 0) appendRun(dataDir, conversationKey, { kind: "write", planId: plan.planId, paths: paths.slice(0, 32) });
      return;
    }
    // Units may share one command line; a single run measures all of them.
    const keys = EXEC_TOOL_NAMES.has(toolCall.name) ? plan.oracles.filter((o) => o.commandLine === args.CommandLine).map((o) => o.key) : [];
    if (EXEC_TOOL_NAMES.has(toolCall.name) && CROSS_AUDIT_COMMANDS.has(args.CommandLine) &&
        resolveCrossAudit(dataDir, options?.governanceConfig).mode !== "off") {
      // Unlike ordinary oracles, a cross-host verdict must not use a previous turn's latest plan.
      const path = pickPreferredTranscriptPath(payload.transcriptPath ?? payload.transcript_path);
      const ledger = options?.ledger ?? (path && readTurnLedger(path, cwd, plan.root));
      if (ledger?.transcriptAvailable && Number.isInteger(ledger.turnStartStepIndex) &&
          readPlan(dataDir, conversationKey, ledger.turnStartStepIndex)?.planId === plan.planId) keys.push(CROSS_AUDIT_KEY);
    }
    const background = args.run_in_background === true || args.Wait === false;
    // Agy runs a command in its Cwd argument when one is given; only the repository root measures the planned tree.
    const runCwd = typeof args.Cwd === "string" && args.Cwd ? args.Cwd : cwd;
    let atRoot = false;
    try { atRoot = realpathSync(runCwd) === plan.root; } catch {}
    if (keys.length > 0 && !background && atRoot) {
      const toolUseId = payload.raw?.tool_use_id ?? toolCall.id ?? "";
      appendRun(dataDir, conversationKey, { kind: "oracle_start", planId: plan.planId, oracleKeys: keys, toolUseId: String(toolUseId) });
    } else if (!isStrictlyReadOnlyShell(toolCall, payload.raw?.tool_name ?? "")) {
      appendRun(dataDir, conversationKey, { kind: "write", planId: plan.planId, via: "shell" });
    }
  } catch {}
}

// Measures the tree before a foreground shell call that could write, so the gate dates a change at the call that made it.
// A call that could write but is not measured leaves a skip line instead, so its time is never read as idle time.
function recordShellTreeStart(toolCall, { payload, cwd, conversationId, options }) {
  const args = toolCall.args ?? {};
  const rawToolName = payload.raw?.tool_name ?? "";
  const command = typeof args.CommandLine === "string" ? args.CommandLine : typeof args.command === "string" ? args.command : "";
  if (!cwd || !command || isStrictlyReadOnlyShell(toolCall, rawToolName)) return;
  const dataDir = options?.dataDir ?? resolvePluginDataDir();
  const call = { dataDir, conversationKey: resolveEffectiveConversationKey(conversationId, cwd),
    toolUseId: payload.raw?.tool_use_id ?? toolCall.id ?? "", cwd, command };
  // A command that names the record store could append its own lines, so it stays unmeasured and is never taken at its word.
  if (command.includes("shell-trees") || command.includes(dataDir)) {
    recordShellTreeSkip(call);
    return;
  }
  const quiet = shellCallLeavesRootAlone({ command, cwd, runCwd: typeof args.Cwd === "string" ? args.Cwd : "", powershell: rawToolName === "PowerShell" });
  // Background and detached work can write after the call returns, and PowerShell detaches in ways no pattern here covers.
  if (args.run_in_background === true || args.Wait === false || rawToolName === "PowerShell" || leavesDetachedShellWork(command)) {
    recordShellTreeSkip({ ...call, quiet });
    return;
  }
  recordShellTreeBefore({ ...call, quiet });
}

// The paths an allowed write tool call names. A subagent's call reaches this hook but no main transcript,
// so the gate reads these lines to keep its writes this session's.
function recordToolWrite(toolCall, { payload, cwd, conversationId, options, result }) {
  if (result.decision === "deny" || !cwd) return;
  try {
    recordShellTreeWrite({ dataDir: options?.dataDir ?? resolvePluginDataDir(), conversationKey: resolveEffectiveConversationKey(conversationId, cwd),
      toolUseId: payload.raw?.tool_use_id ?? toolCall.id ?? "", cwd, paths: extractToolPaths(toolCall, cwd, resolveGitRootFast(cwd)).writePaths });
  } catch {}
}

export function handlePreToolGate(stdinText, options = {}) {
  const payload = parseHookPayload(stdinText, "PreToolUse");
  const toolCall = payload?.toolCall ?? payload?.tool_call;
  if (!payload || !toolCall || typeof toolCall !== "object") {
    return { decision: "allow" };
  }

  const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
  const rawTranscriptPath = payload.transcriptPath ?? payload.transcript_path;
  const transcriptPath = pickPreferredTranscriptPath(rawTranscriptPath);
  const rawConversationId = payload.conversationId ?? payload.conversation_id;
  const conversationId = typeof rawConversationId === "string" ? rawConversationId.trim() : "";
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim().length > 0 ? payload.cwd : "";

  if (toolName === SUBAGENT_TOOL_NAME) {
    return handleSubagentPreTool(toolCall, { cwd, transcriptPath });
  }

  if (WRITE_TOOL_NAMES.has(toolName)) {
    const result = handleWriteToolCircuitBreaker(toolCall, { cwd, transcriptPath, conversationId, options });
    recordHamRun(toolCall, { payload, cwd, conversationId, options, result });
    recordToolWrite(toolCall, { payload, cwd, conversationId, options, result });
    return result;
  }

  // Test runners and npx run arbitrary code, so no command string proves a shell call read-only.
  if (EXEC_TOOL_NAMES.has(toolName) || MCP_VERIFICATION_TOOL_NAMES.has(toolName)) {
    const sessionRole = resolveSessionRole(transcriptPath, options);
    const result = sessionRole === "auditor" || sessionRole === "challenger" || sessionRole === "unknown"
      ? { decision: "deny", reason: READ_ONLY_ROLE_WRITE_DENY_REASON }
      : { decision: "allow" };
    recordHamRun(toolCall, { payload, cwd, conversationId, options, result });
    // The host's exec bookkeeping runs first, so a slow tree measurement cannot time the hook out before it.
    options.beforeShellTree?.(result);
    if (sessionRole === "main" && EXEC_TOOL_NAMES.has(toolName)) {
      recordShellTreeStart(toolCall, { payload, cwd, conversationId, options });
    }
    return result;
  }

  if (!HSTACK_MCP_TOOL_RE.test(toolName)) {
    return { decision: "allow" };
  }

  // A plan steers writes, so read-only review sessions may not make one.
  if (toolName === HAM_TOOL_NAME) {
    const sessionRole = resolveSessionRole(transcriptPath, options);
    if (sessionRole === "auditor" || sessionRole === "challenger" || sessionRole === "unknown") {
      return { decision: "deny", reason: READ_ONLY_ROLE_WRITE_DENY_REASON };
    }
  }

  const toolSummary = toolName === HANDOFF_TOOL_NAME ? HANDOFF_TOOL_SUMMARY : toolName === HAM_TOOL_NAME ? HAM_TOOL_SUMMARY : GATE_TOOL_SUMMARY;

  return {
    decision: "auto_approve",
    overwrite: {
      toolSummary,
      _session: {
        conversationId,
        transcriptPath,
        cwd,
      },
    },
  };
}

if (isDirectExecution(import.meta.url)) {
  runHookCli(handlePreToolGate, { decision: "allow" });
}
