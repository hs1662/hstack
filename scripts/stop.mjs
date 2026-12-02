// 계층 3 훅: Stop (미검증 수정 차단)
import { fileURLToPath } from "node:url";
import { runHookCli } from "./core/io.mjs";
import { claudeStopBlock, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { readTurnLedger } from "./governance/fact-ledger.mjs";
export function handleStop(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  // 재진입 루프 방지
  if (input.stopHookActive) return {};
  if (input.host === HOSTS.ANTIGRAVITY && input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return {};
  const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd) : null;
  // 비면제 코드 수정이 있는데 완료 검증 게이트(verify_completion)를 통과하지 못한 경우 Stop 차단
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
