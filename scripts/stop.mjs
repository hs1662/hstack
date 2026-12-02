// 계층 3 훅: Stop (미검증 수정 차단, Claude Stop 시 토큰 회계·자동 체크포인트 갱신)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { claudeStopBlock, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { DEFAULT_CONFIG, VERIFICATION_TOOL_NAMES } from "./governance/constants.mjs";
import { loadProjectConfig, readGitLedger, readTurnLedger } from "./governance/fact-ledger.mjs";
import {
  readSessionState, saveAutoCheckpoint, updateSessionPollutionState,
} from "./governance/handoff-store.mjs";
export function handleStop(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
  const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd) : null;
  // 1. Stop 시점 최신 토큰 회계 갱신 (P1-3: firstContextTokens 전달) + 오염 시 자동 체크포인트 선저장
  let session = input.conversationId ? readSessionState(input.conversationId, dataDir) : null;
  if (input.conversationId && ledger?.latestUsage) {
    session = updateSessionPollutionState(input.conversationId, ledger.latestUsage, {
      dataDir, config: cfg,
      firstContextTokens: ledger.firstContextTokens,
      transcriptPath: input.transcriptPath,
      stepIndex: ledger.latestPlannerStepIndex,
    });
  }
  if (session?.pollutionAlert && cfg.autoCheckpoint) {
    const git = readGitLedger(input.cwd);
    saveAutoCheckpoint({
      cwd: input.cwd, gitRoot: git.gitRoot, gitLedger: git, ledger, sessionState: session,
      conversationId: input.conversationId, host: input.host, dataDir: opts.dataDir ?? null,
    });
  }
  // 재진입 루프 방지
  if (input.stopHookActive) return {};
  // 2. 비면제 코드 수정이 있는데 완료 검증 게이트(verify_completion)를 통과하지 못한 경우 Stop 차단
  if (ledger?.available && ledger.hasNonExemptWrite) {
    const gateDoneAfterWrite = ledger.lastGatePassed && ledger.lastGateStepIndex >= ledger.lastWriteStepIndex;
    if (!gateDoneAfterWrite) {
      const reason = "[완료 검증 누락] 이번 턴에서 수정한 코드가 있으나 완료 검증 게이트(`mcp_hstack_gate_verify_completion`) 통과 기록이 없습니다. 검증 명령을 실행하고 완료 검증 도구를 통과한 뒤 응답을 마무리하세요.";
      return input.host === HOSTS.CLAUDE ? claudeStopBlock(reason) : { decision: "block", reason };
    }
  }
  return {};
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handleStop(raw));
}
