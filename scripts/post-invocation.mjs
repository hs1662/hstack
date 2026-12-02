// 계층 3 훅: PostInvocation (토큰 회계 + P1-3 기준선 + 언어 카나리아 + 실시간 스래싱 탐지 + P2-7 선저장 체크포인트)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { analyzeField, isExplicitForeignRequest } from "./core/guard.mjs";
import { agyContext, claudeContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { buildForcedDelegationMessage, buildPollutionWarningLine, DEFAULT_CONFIG } from "./governance/constants.mjs";
import { loadProjectConfig, readGitLedger, readTurnLedger } from "./governance/fact-ledger.mjs";
import {
  evaluateThrashing, markAutoHandoffTurn, readSessionState, recordLanguageCanaryTurn,
  saveAutoCheckpoint, updateSessionPollutionState, updateSessionState,
} from "./governance/handoff-store.mjs";
import { computeTurnReceipt } from "./ham/plan.mjs";
export function handlePostInvocation(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
  const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd) : null;
  let session = input.conversationId ? readSessionState(input.conversationId, dataDir) : null;
  // 1. 단일 스냅샷 토큰 회계 갱신 (P1-3: firstContextTokens 기준선 전달)
  if (input.conversationId && ledger?.latestUsage) {
    session = updateSessionPollutionState(input.conversationId, ledger.latestUsage, {
      dataDir, config: cfg,
      firstContextTokens: ledger.firstContextTokens,
      transcriptPath: input.transcriptPath,
      stepIndex: ledger.latestPlannerStepIndex,
    });
  }
  // 2. 한국어 언어 카나리아 갱신
  const notes = [];
  if (input.conversationId && cfg.language === "ko" && ledger?.available && ledger.lastPlannerReply) {
    const res = recordLanguageCanaryTurn({
      conversationId: input.conversationId, cwd: input.cwd, dataDir,
      user: { stepIndex: ledger.lastUserStepIndex ?? 0 },
      reply: { content: ledger.lastPlannerReply, thinking: ledger.lastPlannerThinking },
      request: ledger.lastUserPrompt ?? "", ledger,
    });
    if (res?.state) session = res.state;
    if (!isExplicitForeignRequest(ledger.lastUserPrompt)) {
      const check = analyzeField("content", ledger.lastPlannerReply);
      if (check.status === "drifted") {
        notes.push("[한국어 응답 점검] 방금 응답에서 영어 문장 비중이 높게 감지되었습니다. 다음 단계부터 자연스러운 한국어로 유지하세요.");
      }
    }
  }
  // 3. 실시간 스래싱 감지 (P1-1: latestPlannerStepIndex 기반 중복 발동 방지 + P2-7 선저장 체크포인트)
  if (input.conversationId && ledger?.available) {
    const thrash = evaluateThrashing({
      turnToolFailures: ledger.turnToolFailures,
      turnVerifyFailures: ledger.turnVerifyFailures,
      gateDenialCount: ledger.gateDenialCount,
      pollutionAlert: session?.pollutionAlert ?? false,
      effectiveContextTokens: session?.effectiveContextTokens ?? 0,
      dynamicContextTokens: session?.dynamicContextTokens ?? 0,
      canaryStatus: session?.languageCanary?.status ?? "healthy",
    }, cfg);
    const stepKey = ledger.latestPlannerStepIndex;
    const alreadyAlerted = stepKey !== null && session?.lastThrashingStepIndex === stepKey;
    if (thrash.isThrashing && !alreadyAlerted) {
      const turnKey = ledger.lastUserStepIndex ?? 0;
      markAutoHandoffTurn(input.conversationId, turnKey, thrash.reasons, dataDir);
      updateSessionState(input.conversationId, (prev) => { prev.lastThrashingStepIndex = stepKey; return prev; }, dataDir);
      const git = readGitLedger(input.cwd);
      const saved = saveAutoCheckpoint({
        cwd: input.cwd, gitRoot: git.gitRoot, gitLedger: git, ledger, sessionState: session,
        conversationId: input.conversationId, host: input.host, dataDir: opts.dataDir ?? null,
      });
      notes.push(buildForcedDelegationMessage(thrash.reasons, Boolean(saved)));
    } else if (session?.pollutionAlert && cfg.autoCheckpoint) {
      const git = readGitLedger(input.cwd);
      const saved = saveAutoCheckpoint({
        cwd: input.cwd, gitRoot: git.gitRoot, gitLedger: git, ledger, sessionState: session,
        conversationId: input.conversationId, host: input.host, dataDir: opts.dataDir ?? null,
      });
      if (saved && !alreadyAlerted) notes.push(buildPollutionWarningLine(true));
    }
  }
  // 4. HAM 턴 영수증 (해당 시 기록)
  if (ledger?.hamPlanCalled) {
    const receipt = computeTurnReceipt({ ledger, cwd: input.cwd, dataDir });
    if (receipt?.line) notes.push(receipt.line);
  }
  const msg = notes.join("\n");
  return input.host === HOSTS.CLAUDE ? claudeContext("PostInvocation", msg) : agyContext(msg);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePostInvocation(raw));
}
