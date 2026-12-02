// 계층 3 훅: Stop (작업 트리 변경·영수증 기반 미검증 수정 차단)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { claudeStopBlock, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { isExemptDocOrAssetPath } from "./governance/constants.mjs";
import { readTurnLedger } from "./governance/fact-ledger.mjs";
import {
  clearTurnBaseline, computeWorktreeFingerprint, diffTreesChangedFiles,
  hasTreeReceipt, readTurnBaseline,
} from "./governance/tree-receipt.mjs";
export function handleStop(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const allow = () => {
    if (input.conversationId) clearTurnBaseline(input.conversationId, dataDir);
    return {};
  };
  const block = (reason) => (
    input.host === HOSTS.CLAUDE ? claudeStopBlock(reason) : { decision: "block", reason }
  );
  const fallbackLedger = () => {
    const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd) : null;
    if (ledger?.available && ledger.hasNonExemptWrite) {
      const gateDoneAfterWrite = ledger.lastGatePassed && ledger.lastGateStepIndex >= ledger.lastWriteStepIndex;
      if (!gateDoneAfterWrite) {
        return block("[완료 검증 누락] 이번 턴에서 수정한 코드가 있으나 완료 검증 게이트(`mcp_hstack_gate_verify_completion`) 통과 기록이 없습니다. 검증 명령을 실행하고 완료 검증 도구를 통과한 뒤 응답을 마무리하세요.");
      }
    }
    return allow();
  };
  // 1. Antigravity에서 정상 종료(NO_TOOL_CALL)가 아니면 허용
  if (input.host === HOSTS.ANTIGRAVITY && input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    return allow();
  }
  // 2. stopHookActive면 허용 (재진입 루프 방지)
  if (input.stopHookActive) return allow();
  // 3. conversationId가 없으면 원장 판정, 있는데 기준선이 없으면 허용
  if (!input.conversationId) return fallbackLedger();
  const baseline = readTurnBaseline(input.conversationId, dataDir);
  if (!baseline.exists) return allow();
  // 4. 기준선 또는 현재 지문이 null이면 원장 판정
  if (!baseline.tree) return fallbackLedger();
  const currentTree = computeWorktreeFingerprint(input.cwd, dataDir);
  if (!currentTree) return fallbackLedger();
  // 5. 트리가 기준선과 같으면 허용
  if (currentTree === baseline.tree) return allow();
  // 6. 현재 트리의 검증 통과 영수증이 있으면 허용
  if (hasTreeReceipt(currentTree, dataDir)) return allow();
  // 7. 기준선과 현재 사이 바뀐 파일이 모두 면제 경로이면 허용
  const changed = diffTreesChangedFiles(input.cwd, baseline.tree, currentTree, dataDir);
  if (Array.isArray(changed) && changed.length > 0 && changed.every((f) => isExemptDocOrAssetPath(f))) {
    return allow();
  }
  // 8. 그 외 미검증 작업 트리 변경 차단(기준선 유지)
  return block("[완료 검증 누락] 작업 트리에 미검증 변경이 있으나 완료 검증 게이트(`mcp_hstack_gate_verify_completion`) 통과 영수증이 없습니다. 검증 명령은 파이프·`;`·`||` 없이 단독 또는 `&&`로만 실행하라(예: `node --test`). 검증 명령을 실행하고 완료 검증 도구를 통과한 뒤 응답을 마무리하세요.");
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handleStop(raw));
}
