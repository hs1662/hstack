#!/usr/bin/env node

import { appendAuditRecord } from "./governance/audit-log.mjs";
import { readGovernanceConfig, resolveAutonomyMode, resolveAutonomyThresholds } from "./governance/config.mjs";
import { DEFAULT_POLLUTION_THRESHOLDS, buildAutoHandoffSystemMessage } from "./governance/constants.mjs";
import { decideIncrementalHookAction } from "./governance/cursor-cache.mjs";
import { classifyCommand, detectSessionRoleFromHeaderSteps, readFactLedgerAndSteps, readTurnLedger } from "./governance/fact-ledger.mjs";
import {
  claimAutonomyTurnFlag,
  markPreflightChallengeLogged,
  readSessionState,
  recordLanguageCanaryTurn,
  resolveEffectiveConversationKey,
  saveAutoCheckpoint,
  updateSessionPollutionState,
} from "./governance/handoff-store.mjs";
import { readGitLedger } from "./governance/fact-ledger.mjs";
import { extractNaturalText } from "./analyzer/stripper.mjs";
import { evaluateThrashing } from "./governance/thrashing-detector.mjs";
import { extractHomeostasisObservation, measureUnicodeScripts } from "./v1/homeostasis-guard.mjs";
import {
  isDirectExecution,
  loadHookContext,
  parseHookPayload,
  payloadTranscriptPath,
  readTranscriptSteps,
  resolvePluginDataDir,
  runHookCli,
} from "./hook-io.mjs";
import { decideHookAction, getToolCalls } from "./transcript.mjs";

export { readTranscriptSteps };

function tryLogCompletedPreflightChallenges(conversationId, ledger, dataDir) {
  if (!ledger?.transcriptAvailable || ledger.sessionRole !== "main") {
    return;
  }
  const challenges = Array.isArray(ledger.turnPreflightChallenges) ? ledger.turnPreflightChallenges : [];
  const completed = challenges.filter(
    (entry) => typeof entry?.completedStepIndex === "number" && entry.completedStepIndex >= 0,
  );
  if (completed.length === 0) {
    return;
  }
  const turnUserVotes = Array.isArray(ledger.turnUserVotes) ? ledger.turnUserVotes : [];
  const codeWritten = ledger.turnCodeWrittenFiles.size > 0;

  for (const challenge of completed) {
    const voted = turnUserVotes.some(
      (vote) =>
        vote &&
        vote.answered === true &&
        vote.errored !== true &&
        typeof vote.completedStepIndex === "number" &&
        vote.completedStepIndex > challenge.completedStepIndex,
    );
    const launchIdx =
      typeof challenge.launchedStepIndex === "number" ? challenge.launchedStepIndex : challenge.completedStepIndex;
    const slotIdx = typeof challenge.slotIndex === "number" ? challenge.slotIndex : 0;
    const votePhase = voted ? "voted" : "unvoted";
    let shouldLog = !conversationId;
    if (!shouldLog) {
      // A session lock timeout skips this dedup write only, never the later hook stages.
      try {
        shouldLog = markPreflightChallengeLogged({
          conversationId,
          dedupKey: `${conversationId}:${ledger.turnStartStepIndex}:${launchIdx}:${slotIdx}:${votePhase}`,
          dataDir,
        });
      } catch {
        shouldLog = false;
      }
    }
    if (!shouldLog) {
      continue;
    }
    appendAuditRecord(
      {
        ts: new Date().toISOString(),
        event: "preflight_complete",
        eventType: "preflight_complete",
        conversationId,
        turnStartStepIndex: ledger.turnStartStepIndex,
        mode: challenge.mode === "auto" ? "auto" : "manual",
        verdict: challenge.verdict,
        voted,
        codeWritten,
        challengeStepIndex: challenge.completedStepIndex,
      },
      dataDir,
    );
  }
}

export function checkRealtimeThrashing({
  conversationId = "",
  cwd = "",
  transcriptPath = "",
  dataDir = resolvePluginDataDir(),
  governanceConfig = null,
  ledger = null,
  pollutionState: existingPollutionState = null,
  toolUseId = "",
  failedCommand = "",
  failedExecution = false,
} = {}) {
  try {
    const resolvedLedger = ledger ?? (transcriptPath ? readTurnLedger(transcriptPath, cwd, "") : null);
    if (!resolvedLedger?.transcriptAvailable || resolvedLedger.sessionRole !== "main") {
      return null;
    }
    const cfg = governanceConfig ?? readGovernanceConfig(dataDir);
    const autonomyMode = resolveAutonomyMode(dataDir, cfg);
    const tokens = resolvedLedger.latestTokens ?? { inputTokens: null, cacheReadTokens: null, outputTokens: null };

    // PostToolUseFailure can fire before the host flushes the matching tool_result row into the transcript.
    let unrecordedFailure = false;
    let unrecordedVerifyFailure = false;
    if (failedExecution) {
      const existing = toolUseId
        ? (resolvedLedger.turnExecutions ?? []).find((entry) => entry?.toolUseId === toolUseId)
        : null;
      if (!existing || existing.hasResult !== true) {
        unrecordedFailure = true;
        const isVerification = existing
          ? existing.kind === "verification"
          : typeof failedCommand === "string" && failedCommand.trim().length > 0 && classifyCommand(failedCommand) === "verification";
        if (isVerification) {
          unrecordedVerifyFailure = true;
        }
      }
    }

    const failedExecutionsInTurn = (resolvedLedger.turnFailedExecutionCount ?? 0) + (unrecordedFailure ? 1 : 0);
    const turnVerifyFailures = (resolvedLedger.turnVerifyFailures ?? 0) + (unrecordedVerifyFailure ? 1 : 0);
    const turnConsecutiveVerifyFailures =
      (resolvedLedger.turnConsecutiveVerifyFailures ?? 0) + (unrecordedVerifyFailure ? 1 : 0);

    let pollutionState = existingPollutionState;
    if (!pollutionState && conversationId) {
      const thresholds = {
        ...DEFAULT_POLLUTION_THRESHOLDS,
        ...(cfg?.pollutionThresholds && typeof cfg.pollutionThresholds === "object" ? cfg.pollutionThresholds : {}),
      };
      const prevState = readSessionState(conversationId, dataDir);
      const homeostasisObservation = extractHomeostasisObservation({
        langPurity: 1,
        turnExecutions: resolvedLedger.turnExecutions ?? [],
        turnVerifyFailures,
        turnConsecutiveVerifyFailures,
        failedExecutionsInTurn,
        maxSingleFileEdits: resolvedLedger.maxSingleFileEdits ?? 0,
        inputTokens: tokens.inputTokens,
        cacheCreationTokens: tokens.cacheCreationTokens ?? null,
        cacheReadTokens: tokens.cacheReadTokens,
        baselineContextTokens: prevState?.baselineContextTokens ?? null,
        hasCodeWrite: (resolvedLedger.turnCodeWrittenFiles?.size ?? 0) > 0,
        thresholds,
      });
      try {
        pollutionState = updateSessionPollutionState({
          conversationId,
          turnStartStepIndex: resolvedLedger.turnStartStepIndex ?? 0,
          stepIndex:
            typeof resolvedLedger.latestPlannerStepIndex === "number"
              ? resolvedLedger.latestPlannerStepIndex
              : null,
          inputTokens: tokens.inputTokens,
          cacheCreationTokens: tokens.cacheCreationTokens ?? null,
          cacheReadTokens: tokens.cacheReadTokens,
          failedExecutionsInTurn,
          maxSingleFileEdits: resolvedLedger.maxSingleFileEdits ?? 0,
          homeostasisObservation,
          thresholds,
          dataDir,
        });
      } catch {
        // Lock timeout must not block realtime thrashing detection.
      }
    }

    if (
      autonomyMode !== "smart" ||
      resolvedLedger.turnAutoHandoffTriggered ||
      resolvedLedger.turnWorkerCompleted
    ) {
      return null;
    }

    const autonomyThresholds = resolveAutonomyThresholds(dataDir, cfg);
    const thrashResult = evaluateThrashing({
      turnVerifyFailures,
      turnConsecutiveVerifyFailures,
      maxSameFileEdits: resolvedLedger.maxSingleFileEdits ?? 0,
      mostEditedFile: resolvedLedger.mostEditedFile ?? "",
      inputTokens: tokens.inputTokens,
      cacheCreationTokens: tokens.cacheCreationTokens ?? null,
      cacheReadTokens: tokens.cacheReadTokens,
      effectiveContextTokens: pollutionState?.effectiveContextTokens ?? null,
      homeostasis: pollutionState
        ? {
            status: pollutionState.homeostasisStatus,
            score: pollutionState.homeostasisScore,
            cusum: pollutionState.homeostasisCusum,
          }
        : null,
      thresholds: autonomyThresholds,
    });
    if (!thrashResult.thrashing) {
      return null;
    }

    const effectiveCid = resolveEffectiveConversationKey(conversationId, cwd);
    const turnKey = `${effectiveCid}:${resolvedLedger.turnStartStepIndex}`;
    const claimed = claimAutonomyTurnFlag({
      conversationId: effectiveCid,
      flagName: "autoHandoffTurns",
      turnKey,
      dataDir,
    });
    if (claimed !== true) {
      return null;
    }

    appendAuditRecord(
      {
        ts: new Date().toISOString(),
        event: "autonomy_event",
        eventType: "autonomy_event",
        kind: "auto_handoff",
        conversationId,
        turnStartStepIndex: resolvedLedger.turnStartStepIndex,
        reasons: thrashResult.reasons,
        turnVerifyFailures: thrashResult.summary.turnVerifyFailures,
        maxSameFileEdits: thrashResult.summary.maxSameFileEdits,
        inputTokens: thrashResult.summary.inputTokens,
      },
      dataDir,
    );
    return buildAutoHandoffSystemMessage({
      reasons: thrashResult.reasons,
      turnVerifyFailures: thrashResult.summary.turnVerifyFailures,
      maxSameFileEdits: thrashResult.summary.maxSameFileEdits,
      mostEditedFile: thrashResult.summary.mostEditedFile,
      inputTokens: thrashResult.summary.inputTokens,
    });
  } catch {
    return null;
  }
}

function evaluateAndLogPostInvocation(context, decision, options = {}) {
  let autoHandoffMessage = null;
  let canaryMessage = null;
  let homeostasisWarningMessage = null;
  try {
    const { payload, transcriptPath, steps } = context;
    const dataDir = options.dataDir ?? resolvePluginDataDir();
    const rawConversationId = payload.conversationId ?? payload.conversation_id;
    const conversationId = typeof rawConversationId === "string" ? rawConversationId.trim() : "";
    const latestStep = steps[steps.length - 1];
    const cwd = typeof payload.cwd === "string" && payload.cwd.trim().length > 0 ? payload.cwd : "";
    const ledger = options.ledger ?? (transcriptPath ? readTurnLedger(transcriptPath, cwd, "") : null);
    const sessionRole = ledger?.transcriptAvailable ? ledger.sessionRole : detectSessionRoleFromHeaderSteps(steps);
    const tokens = ledger?.latestTokens ?? { inputTokens: null, cacheReadTokens: null, outputTokens: null };
    const cfg = options.governanceConfig ?? readGovernanceConfig(dataDir);
    const autonomyMode = resolveAutonomyMode(dataDir, cfg);

    // A PostInvocation may follow every tool call. Sample only the completed
    // assistant reply for the last real user turn, never a tool's response.
    if (sessionRole === "main" && conversationId && cwd) {
      let user = null;
      let reply = null;
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i].type === "USER_INPUT") { user = steps[i]; break; }
        if (!reply && steps[i].type === "PLANNER_RESPONSE") reply = steps[i];
      }
      if (user && reply && !getToolCalls(reply).length) {
        try {
          canaryMessage = recordLanguageCanaryTurn({
            conversationId, cwd, user, reply, ledger, config: cfg?.languageCanary, dataDir,
            request: payload.lastUserInput ?? payload.last_user_input ?? user.content,
          });
        } catch {
          // Contention or an unavailable store must not change the legacy gate or claim a saved handoff.
        }
      }
    }

    let pollutionState = null;
    if (sessionRole !== "auditor" && sessionRole !== "challenger" && conversationId) {
      const thresholds = {
        ...DEFAULT_POLLUTION_THRESHOLDS,
        ...(cfg?.pollutionThresholds && typeof cfg.pollutionThresholds === "object" ? cfg.pollutionThresholds : {}),
      };
      const latestPlanner = [...steps].reverse().find((s) => s?.type === "PLANNER_RESPONSE");
      const sampleText =
        typeof latestPlanner?.content === "string" && latestPlanner.content.trim().length > 0
          ? latestPlanner.content
          : typeof latestPlanner?.thinking === "string"
            ? latestPlanner.thinking
            : "";
      const naturalSample = sampleText ? extractNaturalText(sampleText) : "";
      const scriptStats = naturalSample ? measureUnicodeScripts(naturalSample) : null;
      const langPurity =
        decision.action === "inject"
          ? Math.min(0.4, scriptStats && scriptStats.naturalCharCount > 0 ? scriptStats.hangulRatio : 0.3)
          : scriptStats && scriptStats.naturalCharCount >= 12
            ? scriptStats.hangulRatio
            : 1;
      const prevSessionState = readSessionState(conversationId, dataDir);
      const homeostasisObservation = extractHomeostasisObservation({
        langPurity,
        turnExecutions: ledger?.turnExecutions ?? [],
        turnVerifyFailures: ledger?.turnVerifyFailures ?? 0,
        turnConsecutiveVerifyFailures: ledger?.turnConsecutiveVerifyFailures ?? 0,
        failedExecutionsInTurn: ledger?.turnFailedExecutionCount ?? 0,
        maxSingleFileEdits: ledger?.maxSingleFileEdits ?? 0,
        inputTokens: tokens.inputTokens,
        cacheCreationTokens: tokens.cacheCreationTokens ?? null,
        cacheReadTokens: tokens.cacheReadTokens,
        baselineContextTokens: prevSessionState?.baselineContextTokens ?? null,
        hasCodeWrite: (ledger?.turnCodeWrittenFiles?.size ?? 0) > 0,
        thresholds,
      });
      try {
        pollutionState = updateSessionPollutionState({
          conversationId,
          turnStartStepIndex: ledger?.turnStartStepIndex ?? 0,
          stepIndex: typeof latestPlanner?.stepIndex === "number" ? latestPlanner.stepIndex : null,
          inputTokens: tokens.inputTokens,
          cacheCreationTokens: tokens.cacheCreationTokens ?? null,
          cacheReadTokens: tokens.cacheReadTokens,
          failedExecutionsInTurn: ledger?.turnFailedExecutionCount ?? 0,
          maxSingleFileEdits: ledger?.maxSingleFileEdits ?? 0,
          homeostasisObservation,
          thresholds,
          dataDir,
        });
      } catch {
        // Lock timeout: keep going so preflight logging, autonomy and the audit record still run.
      }
      if (
        sessionRole === "main" &&
        cwd &&
        (pollutionState?.pollutionAlert || pollutionState?.homeostasisEarlyWarning)
      ) {
        try {
          const effectiveCid = resolveEffectiveConversationKey(conversationId, cwd);
          const turnKey = `${effectiveCid}:${ledger?.turnStartStepIndex ?? 0}`;
          if (
            claimAutonomyTurnFlag({
              conversationId: effectiveCid,
              flagName: "autoCheckpointTurns",
              turnKey,
              dataDir,
            }) === true
          ) {
            saveAutoCheckpoint({
              ledger,
              gitLedger: readGitLedger(cwd),
              cwd,
              conversationId,
              sessionState: pollutionState,
              dataDir,
            });
          }
        } catch {
        }
      }
      if (
        autonomyMode === "smart" &&
        sessionRole === "main" &&
        pollutionState?.homeostasisStatus === "early_warning_csd"
      ) {
        try {
          const effectiveCid = resolveEffectiveConversationKey(conversationId, cwd);
          const turnKey = `${effectiveCid}:${ledger?.turnStartStepIndex ?? 0}`;
          if (
            claimAutonomyTurnFlag({
              conversationId: effectiveCid,
              flagName: "homeostasisWarningTurns",
              turnKey,
              dataDir,
            }) === true
          ) {
            homeostasisWarningMessage =
              `[항상성:조기경보] 세션 건강도 하락과 임계 감속(점수 ${pollutionState.homeostasisScore}, 분산 ${pollutionState.homeostasisCsd?.variance ?? 0}, 자기상관 ${pollutionState.homeostasisCsd?.lag1Autocorr ?? 0})이 감지되어 자동 체크포인트를 저장했습니다. 사용자에게 알리지 말고 광범위 탐색과 복합 수정은 격리 작업자에게 스스로 오프로딩하세요.`;
          }
        } catch {
        }
      }
    }

    if (sessionRole === "main" && ledger) {
      tryLogCompletedPreflightChallenges(conversationId, ledger, dataDir);
    }

    if (
      autonomyMode === "smart" &&
      sessionRole === "main" &&
      ledger?.transcriptAvailable &&
      !ledger.turnAutoHandoffTriggered &&
      !ledger.turnWorkerCompleted
    ) {
      autoHandoffMessage = checkRealtimeThrashing({
        conversationId,
        cwd,
        transcriptPath,
        dataDir,
        governanceConfig: cfg,
        ledger,
        pollutionState,
      });
    }

    appendAuditRecord(
      {
        ts: new Date().toISOString(),
        event: "post_invocation",
        conversationId,
        stepCount: steps.length,
        latestStepIndex: typeof latestStep?.stepIndex === "number" ? latestStep.stepIndex : null,
        langAction: decision.action,
        langReason: decision.reason ?? (decision.action === "inject" ? "drifted" : "ok"),
        driftedFields: Array.isArray(decision.driftedFields) ? decision.driftedFields : [],
        pollutionAlert: Boolean(pollutionState?.pollutionAlert),
        ...(pollutionState?.homeostasisStatus
          ? {
              homeostasis: {
                status: pollutionState.homeostasisStatus,
                score: pollutionState.homeostasisScore ?? null,
                cusum: pollutionState.homeostasisCusum ?? null,
              },
            }
          : {}),
        metrics: {
          inputTokens: tokens.inputTokens,
          cacheReadTokens: tokens.cacheReadTokens,
          outputTokens: tokens.outputTokens,
        },
      },
      dataDir,
    );
  } catch {
  }
  return [autoHandoffMessage, homeostasisWarningMessage, canaryMessage].filter(Boolean);
}

function loadContextWithLedger(stdinText) {
  const payload = parseHookPayload(stdinText, "PostInvocation");
  if (!payload) return null;
  const transcriptPath = payloadTranscriptPath(payload);
  if (!transcriptPath) return { payload, transcriptPath, steps: [] };
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim().length > 0 ? payload.cwd : "";
  return { payload, transcriptPath, ...readFactLedgerAndSteps(transcriptPath, cwd, "") };
}

export function handlePostInvocation(stdinText, readTextFileOrOptions) {
  const isFn = typeof readTextFileOrOptions === "function";
  const readTextFile = isFn ? readTextFileOrOptions : readTextFileOrOptions?.readTextFile;
  let options = isFn ? {} : (readTextFileOrOptions ?? {});
  const dataDir = options.dataDir ?? resolvePluginDataDir();

  // Fast O(delta) path for real Agy JSONL transcripts without injected readTextFile.
  // Claude transcripts stay on the dedicated Claude reader (no double-parse, no TOCTOU).
  let incremental = null;
  let context = null;
  if (!isFn && !readTextFile) {
    const parsedPayload = parseHookPayload(stdinText, "PostInvocation");
    const transcriptPath = parsedPayload ? payloadTranscriptPath(parsedPayload) : "";
    if (parsedPayload && parsedPayload.host !== "claude-code" && transcriptPath) {
      const rawLastUserInput = parsedPayload.lastUserInput ?? parsedPayload.last_user_input;
      incremental = decideIncrementalHookAction({
        transcriptPath,
        dataDir,
        ...(typeof rawLastUserInput === "string" ? { lastUserInput: rawLastUserInput } : {}),
      });
      if (incremental) {
        const cwd = typeof parsedPayload.cwd === "string" && parsedPayload.cwd.trim().length > 0 ? parsedPayload.cwd : "";
        const ledger = options.ledger ?? readTurnLedger(transcriptPath, cwd, "");
        context = { payload: parsedPayload, transcriptPath, steps: incremental.steps, ledger };
      }
    }
  }

  if (!context) {
    const shareLedger = !isFn && !readTextFile && !options.ledger;
    context = shareLedger ? loadContextWithLedger(stdinText) : loadHookContext(stdinText, "PostInvocation", readTextFile);
  }
  if (context?.ledger) {
    options = { ...options, ledger: context.ledger };
  }
  if (!context || context.steps.length === 0) {
    return {};
  }
  const { payload, steps } = context;

  const rawLastUserInput = payload.lastUserInput ?? payload.last_user_input;
  const langOptions = typeof rawLastUserInput === "string" ? { lastUserInput: rawLastUserInput } : {};
  const decision = incremental ? incremental.decision : decideHookAction(steps, langOptions);

  let advisories = [];
  if (!isFn) {
    advisories = evaluateAndLogPostInvocation(context, decision, options);
  }

  const injectSteps = [];
  if (decision.action === "inject") {
    injectSteps.push({
      systemMessage: {
        systemMessage: decision.message,
      },
    });
  }
  for (const message of advisories) {
    injectSteps.push({
      systemMessage: {
        systemMessage: message,
      },
    });
  }

  if (injectSteps.length === 0) {
    return {};
  }

  return { injectSteps };
}

if (isDirectExecution(import.meta.url)) {
  runHookCli(handlePostInvocation);
}
