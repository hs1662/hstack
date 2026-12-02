// 계층 3 훅: PostToolUse (명령 실행 결과 기록 + 실패 시 실시간 스래싱 탐지 및 자동 체크포인트 선저장)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { agyContext, claudeContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { buildForcedDelegationMessage } from "./governance/constants.mjs";
import { loadProjectConfig, readGitLedger, readTurnLedger } from "./governance/fact-ledger.mjs";
import {
  evaluateThrashing, markAutoHandoffTurn, readSessionState,
  saveAutoCheckpoint, updateSessionPollutionState,
} from "./governance/handoff-store.mjs";
export function handlePostToolUse(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const isFailure = Boolean(input.toolError) || input.eventName === "PostToolUseFailure"
    || (typeof input.toolResult === "object" && input.toolResult?.is_error === true);
  if (!isFailure || !input.conversationId) return {};
  const cfg = loadProjectConfig(input.cwd);
  const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd) : null;
  let session = readSessionState(input.conversationId, dataDir);
  const cmd = String(input.toolArgs?.CommandLine ?? input.toolArgs?.command ?? "");
  const isCurrentVerifyFail = cmd && /test|lint|check|build|pytest|jest|vitest|tiers\.mjs/i.test(cmd);
  const notYetRecorded = Boolean(input.toolUseId) && ledger?.available && !ledger.failedCommands.some((c) => c.command === cmd && c.stepIndex >= ledger.latestPlannerStepIndex);
  const extraFail = (!ledger?.available || input.eventName === "PostToolUseFailure" || notYetRecorded) ? 1 : 0;
  const totalFailures = (ledger?.turnToolFailures ?? 0) + extraFail;
  if (ledger?.latestUsage || totalFailures >= 4) {
    session = updateSessionPollutionState(input.conversationId, ledger?.latestUsage ?? session?.lastUsage ?? {}, {
      dataDir, config: cfg, firstContextTokens: ledger?.firstContextTokens,
      transcriptPath: input.transcriptPath, stepIndex: ledger?.latestPlannerStepIndex,
      failedExecutionsInTurn: totalFailures,
    });
  }
  const thrash = evaluateThrashing({
    turnToolFailures: totalFailures,
    turnVerifyFailures: (ledger?.turnVerifyFailures ?? 0) + (isCurrentVerifyFail ? extraFail : 0),
    gateDenialCount: ledger?.gateDenialCount ?? 0,
    pollutionAlert: session?.pollutionAlert ?? false,
    effectiveContextTokens: session?.effectiveContextTokens ?? 0,
    dynamicContextTokens: session?.dynamicContextTokens ?? 0,
    canaryStatus: session?.languageCanary?.status ?? "healthy",
  }, cfg);
  if (!thrash.isThrashing) return {};
  const turnKey = ledger?.lastUserStepIndex ?? 0;
  markAutoHandoffTurn(input.conversationId, turnKey, thrash.reasons, dataDir);
  const git = readGitLedger(input.cwd);
  const saved = saveAutoCheckpoint({
    cwd: input.cwd, gitRoot: git.gitRoot, gitLedger: git, ledger, sessionState: session,
    conversationId: input.conversationId, host: input.host, dataDir: opts.dataDir ?? null,
  });
  const msg = buildForcedDelegationMessage(thrash.reasons, Boolean(saved));
  return input.host === HOSTS.CLAUDE ? claudeContext(input.eventName || "PostToolUse", msg) : agyContext(msg);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePostToolUse(raw));
}
