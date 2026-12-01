#!/usr/bin/env node

import { lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_DOCTOR_BLOCK } from "./host/hook-response.mjs";
import { appendAuditRecord } from "./governance/audit-log.mjs";
import { readGovernanceConfig, resolveAutonomyMode, resolveHamMode } from "./governance/config.mjs";
import {
  DEFAULT_POLLUTION_THRESHOLDS,
  HAM_EXPLICIT_MESSAGE,
  HAM_NATURAL_MESSAGE,
  HAM_NATURAL_USER_MARKDOWN,
  INJECT_STEP_BUDGET_BYTES,
  INJECT_TURN_BUDGET_BYTES,
  KOREAN_THINKING_ANCHOR_MESSAGE,
  PROMPT_ROUTE_SYSTEM_MESSAGE,
  buildProactiveOffloadSystemMessage,
  computeEffectiveContextTokens,
} from "./governance/constants.mjs";
import {
  detectSessionRoleFromUserInput,
  readFactLedgerAndSteps,
  readTurnLedger,
  resolveGitRootFast,
  snapshotWorkingTree,
} from "./governance/fact-ledger.mjs";
import {
  claimAutonomyTurnFlag,
  formatAutoCheckpointSummary,
  readAutoCheckpoint,
  readSessionState,
  resolveEffectiveConversationKey,
  saveTurnSnapshot,
} from "./governance/handoff-store.mjs";
import {
  isDirectExecution,
  parseHookPayload,
  pickPreferredTranscriptPath,
  resolvePluginDataDir,
  runHookCli,
} from "./hook-io.mjs";
import { detectHamTrigger } from "./ham/detect.mjs";
import { isHostGeneratedPrompt } from "./host/claude-transcript.mjs";

// A detector fault must not cost the turn its other guidance.
function safeDetectHam(prompt, detect = detectHamTrigger) {
  try {
    return detect(prompt);
  } catch {
    return null;
  }
}

function hamStep(mode) {
  return mode === "natural"
    ? { systemMessage: { systemMessage: HAM_NATURAL_MESSAGE, metadata: { user_markdown: HAM_NATURAL_USER_MARKDOWN } } }
    : { systemMessage: { systemMessage: HAM_EXPLICIT_MESSAGE } };
}

// Steps arrive in priority order; the first one over either budget is dropped with everything after it.
export function capInjectSteps(steps, onDrop) {
  let total = 0;
  let overflowed = false;
  return steps.filter((step) => {
    const bytes = Buffer.byteLength(step.systemMessage?.systemMessage ?? "", "utf8");
    overflowed ||= bytes > INJECT_STEP_BUDGET_BYTES || total + bytes > INJECT_TURN_BUDGET_BYTES;
    if (overflowed) {
      onDrop(bytes);
      return false;
    }
    total += bytes;
    return true;
  });
}

const SLASH_COMMAND_BYPASS_RE = /\/(?:hstack:)?hstack-(?:preflight|handoff)\b/i;

const SAFETY_TARGET_RE =
  /(?:timingSafeEqual|파일\s*잠금|락\s*파일|withFileLock|withSessionLock|lock|임시\s*파일(?:\s*rename)?|원자적\s*교체|만료\s*(?:시간\s*)?검증|서명\s*검증|권한\s*검증|입력\s*검증|인증\s*검증|CSRF|하위\s*호환|폴백|fallback|legacy)/i;
const SAFETY_REMOVAL_ACTION_RE = /(?:빼|제거|삭제|걷어내|단순화|바꾸|바꿔|교체|끄|생략|없이)/;
const MASSIVE_ARCH_RE =
  /(?:전면\s*리팩터링|아키텍처\s*전면\s*교체|메모리\s*(?:Map|객체)?\s*캐시로\s*(?:다\s*)?바꾸|이벤트\s*버스|플러그인\s*구조|DI\s*컨테이너|DB\s*계약|API\s*계약\s*파손|스키마\s*전면\s*변경)/i;

const LEADING_REVIEW_CONTEXT_RE =
  /(?:깔끔하지\s*않|맞지|낫지\s*않|괜찮을까|어떨까|바꾸자|바꿔\s*줘|걷어내자|빼고|설계\s*검토|타당성(?:만)?\s*검토|단순화해서|바로\s*수정해\s*줘)/;

const WORK_INTENT_RE =
  /(?:수정|구현|개발|작성|추가|고쳐|고치|리팩터링|적용|해결|점검|분석|최적화|개선|교체|분리|정리|통합|테스트|빌드|배포|fix|implement|refactor|build|debug|update|add|migrate|deploy)/i;
const SIMPLE_QUESTION_ENDING_RE = /(?:\?|뭐야|뭔가|왜\s*(?:그래|뜬|보여|나와|그러)|알려\s*줘|설명해\s*줘|궁금해|어때|가능해)\s*$/;

export function shouldAutoOffloadTurn(promptText) {
  if (typeof promptText !== "string") {
    return false;
  }
  const trimmed = promptText.trim();
  if (trimmed.length === 0 || SLASH_COMMAND_BYPASS_RE.test(trimmed)) {
    return false;
  }
  if (/^\/[a-z0-9:_-]+$/i.test(trimmed)) {
    return false;
  }
  if (!WORK_INTENT_RE.test(trimmed)) {
    return false;
  }
  if (trimmed.length < 48 && SIMPLE_QUESTION_ENDING_RE.test(trimmed) && !/(?:수정|구현|개발|고쳐|적용|추가|리팩터링|fix|implement|refactor)/i.test(trimmed)) {
    return false;
  }
  return true;
}

export function shouldAutoChallengePrompt(promptText) {
  if (typeof promptText !== "string") {
    return { matched: false, signals: [] };
  }
  const trimmed = promptText.trim();
  if (trimmed.length === 0 || SLASH_COMMAND_BYPASS_RE.test(trimmed)) {
    return { matched: false, signals: [] };
  }

  const signals = [];
  if (SAFETY_TARGET_RE.test(trimmed) && SAFETY_REMOVAL_ACTION_RE.test(trimmed)) {
    signals.push("safety_removal_proposal");
  }
  if (MASSIVE_ARCH_RE.test(trimmed)) {
    signals.push("architecture_overhaul_proposal");
  }

  if (signals.length === 0 || !LEADING_REVIEW_CONTEXT_RE.test(trimmed)) {
    return { matched: false, signals: [] };
  }

  signals.push("leading_or_design_review_context");
  return { matched: true, signals };
}

function armedDoctorProbe(payload, prompt, dataDir) {
  const nonce = typeof prompt === "string" && /^\/ham-mode doctor-probe ([0-9a-f]{32})$/.exec(prompt.trim())?.[1];
  if (!nonce) return null;
  try {
    const base = join(dataDir, "doctor", nonce);
    if (!lstatSync(`${base}.arm`).isFile()) return null;
    const raw = payload.raw ?? payload;
    const receipt = { keys: Object.keys(raw).sort(), prompt };
    if (payload.host !== "claude-code") receipt.invocationNum = raw.invocationNum ?? raw.invocation_num;
    // Exclusive creation elects one recipient even if two hooks see the same arm.
    writeFileSync(`${base}.out`, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
    try {
      unlinkSync(`${base}.arm`);
    } catch (err) {
      unlinkSync(`${base}.out`);
      throw err;
    }
    return payload.host === "claude-code" ? CLAUDE_DOCTOR_BLOCK : { terminationBehavior: "terminate" };
  } catch {
    return null;
  }
}

export function handlePreInvocation(stdinText, options = {}) {
  const payload = parseHookPayload(stdinText, "PreInvocation");
  if (!payload) {
    return {};
  }

  const rawInv = payload.invocationNum ?? payload.invocation_num;
  const invocationNum = rawInv === undefined || rawInv === null || rawInv === "" ? 0 : Number(rawInv);
  if (Number.isFinite(invocationNum) && invocationNum > 0) {
    return {};
  }

  const dataDir = options?.dataDir ?? resolvePluginDataDir();
  const rawPrompt = payload.lastUserInput ?? payload.last_user_input;
  const probe = armedDoctorProbe(payload, rawPrompt, dataDir);
  if (probe) return probe;

  const rawConversationId = payload.conversationId ?? payload.conversation_id;
  const conversationId = typeof rawConversationId === "string" ? rawConversationId.trim() : "";
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim().length > 0 ? payload.cwd : "";
  const transcriptPath = pickPreferredTranscriptPath(payload.transcriptPath ?? payload.transcript_path);
  const effectiveCid = resolveEffectiveConversationKey(conversationId, cwd);

  const isClaude = payload.host === "claude-code";
  // Claude fires UserPromptSubmit for a finished background task too; the transcript reader keeps that inside the turn.
  const opensTurn = !(isClaude && isHostGeneratedPrompt(rawPrompt));
  const claudeLoaded =
    !options?.ledger && isClaude && transcriptPath ? readFactLedgerAndSteps(transcriptPath, cwd, "") : null;
  const ledger = options?.ledger ?? claudeLoaded?.ledger ?? (transcriptPath ? readTurnLedger(transcriptPath, cwd, "") : null);
  const turnStartStepIndex = ledger?.transcriptAvailable ? ledger.turnStartStepIndex : 0;

  // Turn-start baseline so Stop can see files that shell commands change during this turn.
  if (cwd && isClaude && opensTurn) {
    const lastStep = claudeLoaded?.steps?.at(-1);
    const alreadyRecordedPrompt =
      ledger?.transcriptAvailable &&
      lastStep?.type === "USER_INPUT" &&
      ledger.turnExecutions.length === 0 &&
      ledger.turnWrittenFiles.size === 0;
    saveTurnSnapshot(
      alreadyRecordedPrompt
        ? { conversationId: effectiveCid, turnStartStepIndex, snapshot: snapshotWorkingTree(cwd), dataDir }
        : {
            conversationId: effectiveCid,
            turnStartStepIndex: null,
            afterStepIndex: ledger?.transcriptAvailable ? turnStartStepIndex : -1,
            snapshot: snapshotWorkingTree(cwd),
            dataDir,
          },
    );
  } else if (cwd && !isClaude && ledger?.transcriptAvailable) {
    saveTurnSnapshot({ conversationId: effectiveCid, turnStartStepIndex, snapshot: snapshotWorkingTree(cwd), dataDir });
  }

  const governanceConfig = options?.governanceConfig ?? readGovernanceConfig(dataDir);
  const sessionRole = ledger?.transcriptAvailable
    ? ledger.sessionRole
    : typeof rawPrompt === "string"
      ? detectSessionRoleFromUserInput(rawPrompt)
      : "main";
  const turnKey = `${effectiveCid}:${turnStartStepIndex}`;
  const injectSteps = [];
  const audit = (record) => {
    if (options?.skipAuditLog !== true) {
      appendAuditRecord({ ts: new Date().toISOString(), conversationId: effectiveCid, turnStartStepIndex, ...record }, dataDir);
    }
  };
  // Every exit goes through here so the ham guidance always lands last and the turn budget holds.
  const finish = () => {
    const ham = opensTurn && sessionRole === "main" ? safeDetectHam(rawPrompt, options?.detectHamTrigger) : null;
    const hamMode = ham && ham.mode !== "none" ? resolveHamMode(dataDir, governanceConfig) : "off";
    if (ham?.mode === "explicit" ? hamMode !== "off" : ham?.mode === "natural" && hamMode === "auto") {
      audit({ event: "autonomy_event", eventType: "autonomy_event", kind: "ham_route", trigger: ham.mode, why: ham.why });
      injectSteps.push(hamStep(ham.mode));
    }
    const kept = capInjectSteps(injectSteps, (dropped) =>
      audit({ event: "inject_dropped", eventType: "inject_dropped", bytes: dropped }));
    return kept.length > 0 ? { injectSteps: kept } : {};
  };

  if (sessionRole === "main") {
    const sessionState = conversationId ? readSessionState(conversationId, dataDir) : null;
    const rawThresholds = governanceConfig?.pollutionThresholds;
    const threshold =
      rawThresholds && typeof rawThresholds === "object" && Number.isFinite(rawThresholds.inputTokensWarning)
        ? rawThresholds.inputTokensWarning
        : DEFAULT_POLLUTION_THRESHOLDS.inputTokensWarning;
    const dynamicLimit =
      rawThresholds && typeof rawThresholds === "object" && Number.isFinite(rawThresholds.dynamicTokensWarning)
        ? rawThresholds.dynamicTokensWarning
        : DEFAULT_POLLUTION_THRESHOLDS.dynamicTokensWarning;
    const hardLimit =
      rawThresholds && typeof rawThresholds === "object" && Number.isFinite(rawThresholds.hardContextTokensWarning)
        ? rawThresholds.hardContextTokensWarning
        : DEFAULT_POLLUTION_THRESHOLDS.hardContextTokensWarning;
    const totalContextTokens = computeEffectiveContextTokens(ledger?.latestTokens ?? null) ?? 0;
    const isHighContext = Boolean(sessionState?.pollutionAlert) || totalContextTokens >= threshold;
    if (isHighContext) {
      const claimedAnchor = claimAutonomyTurnFlag({
        conversationId: effectiveCid,
        flagName: "koreanAnchorTurns",
        turnKey,
        dataDir,
      });
      if (claimedAnchor === true) {
        injectSteps.push({
          systemMessage: {
            systemMessage: KOREAN_THINKING_ANCHOR_MESSAGE,
          },
        });
      }
    }

    const hamCheck = opensTurn ? safeDetectHam(rawPrompt, options?.detectHamTrigger) : null;
    const hamModeCheck = hamCheck && hamCheck.mode !== "none" ? resolveHamMode(dataDir, governanceConfig) : "off";
    const hamActive =
      hamCheck?.mode === "explicit"
        ? hamModeCheck !== "off"
        : hamCheck?.mode === "natural" && hamModeCheck === "auto";
    const effectiveTokens = sessionState?.effectiveContextTokens ?? totalContextTokens;
    const dynamicTokens = sessionState?.dynamicContextTokens ?? 0;
    const needsAutonomousOffload =
      effectiveTokens >= hardLimit ||
      dynamicTokens >= dynamicLimit ||
      sessionState?.homeostasisStatus === "early_warning_csd" ||
      sessionState?.homeostasisStatus === "distill_required" ||
      sessionState?.languageCanary?.status === "handoff_required";

    if (
      opensTurn &&
      !hamActive &&
      resolveAutonomyMode(dataDir, governanceConfig) === "smart" &&
      needsAutonomousOffload &&
      shouldAutoOffloadTurn(rawPrompt)
    ) {
      const claimedOffload = claimAutonomyTurnFlag({
        conversationId: effectiveCid,
        flagName: "proactiveOffloadTurns",
        turnKey,
        dataDir,
      });
      if (claimedOffload === true) {
        const gitRoot = cwd ? resolveGitRootFast(cwd) : "";
        const ckpt = cwd ? readAutoCheckpoint({ cwd, gitRoot, dataDir }) : null;
        const checkpointSummary = formatAutoCheckpointSummary(ckpt);
        audit({
          event: "autonomy_event",
          eventType: "autonomy_event",
          kind: "proactive_offload",
          effectiveContextTokens: effectiveTokens,
          dynamicContextTokens: dynamicTokens,
          hasAutoCheckpoint: Boolean(ckpt),
        });
        injectSteps.push({
          systemMessage: {
            systemMessage: buildProactiveOffloadSystemMessage({ checkpointSummary }),
          },
        });
      }
    }
  }

  if (resolveAutonomyMode(dataDir, governanceConfig) !== "smart") {
    return finish();
  }

  const evaluation = opensTurn ? shouldAutoChallengePrompt(rawPrompt) : { matched: false };
  if (!evaluation.matched) {
    return finish();
  }

  if (sessionRole !== "main") {
    return finish();
  }

  const claimed = claimAutonomyTurnFlag({
    conversationId: effectiveCid,
    flagName: "promptRouteTurns",
    turnKey,
    dataDir,
  });
  if (claimed !== true) {
    return finish();
  }

  audit({ event: "autonomy_event", eventType: "autonomy_event", kind: "prompt_route", signals: evaluation.signals });

  injectSteps.push({
    systemMessage: {
      systemMessage: PROMPT_ROUTE_SYSTEM_MESSAGE,
    },
  });

  return finish();
}

if (isDirectExecution(import.meta.url)) {
  runHookCli(handlePreInvocation);
}
