// 계층 3 훅: Stop (작업 트리 변경·영수증 기반 미검증 수정 차단)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { claudeStopBlock, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { isExemptDocOrAssetPath } from "./governance/constants.mjs";
import { readTurnLedger } from "./governance/fact-ledger.mjs";
import {
  clearTurnBaseline, computeWorktreeFingerprint, diffTreesChangedFiles,
  hasTreeReceipt, incrementTurnBaselineBlocks, readTurnBaseline, recordStopDiagnostic, resetTurnBaselineBlocks,
} from "./governance/tree-receipt.mjs";
export function handleStop(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const key = input.baselineKey;
  const isWorker = input.host === HOSTS.ANTIGRAVITY && Boolean(input.rootConversationId && input.conversationId && input.conversationId !== input.rootConversationId);
  const isBusy = input.fullyIdle === false || input.backgroundTasks.some((t) => t?.status === "running");
  const allow = () => {
    if (key && !isBusy && !isWorker) clearTurnBaseline(key, dataDir);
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
  // 2~3. 키가 없으면 원장 판정, 기준선이 없으면 허용(워커도 루트 기준선 유지)
  if (!key) return fallbackLedger();
  const baseline = readTurnBaseline(key, dataDir);
  if (!baseline.exists) return allow();
  // 5. 기준선 또는 현재 지문이 null이면 원장 판정
  if (!baseline.tree) return fallbackLedger();
  const currentTree = computeWorktreeFingerprint(input.cwd, dataDir, { scopeKey: key });
  if (!currentTree) return fallbackLedger();
  // 6. 트리가 기준선과 같거나 영수증/면제 경로이면 허용(비유휴이면 기준선 보존)
  if (currentTree === baseline.tree) return allow();
  if (hasTreeReceipt(currentTree, dataDir)) return allow();
  const changed = diffTreesChangedFiles(input.cwd, baseline.tree, currentTree, dataDir, { scopeKey: key });
  if (Array.isArray(changed) && changed.length > 0 && changed.every((f) => isExemptDocOrAssetPath(f))) {
    return allow();
  }
  if (!isWorker) {
    // 6. 반복 상한: 3회 차단 뒤 4번째 Stop은 허용(비유휴면 기준선 보존+blocks 0, 유휴면 삭제) 및 경고
    if (baseline.blocks >= 3) {
      if (isBusy) resetTurnBaselineBlocks(key, dataDir);
      else clearTurnBaseline(key, dataDir);
      const warn = "[완료 검증 상한 초과] 미검증 작업 트리 변경으로 3회 차단되었으나 해결되지 않아 이번 종료를 허용했습니다. 변경 사항을 직접 확인하고 검증을 실행하세요.";
      if (input.host === HOSTS.CLAUDE) return { systemMessage: warn };
      recordStopDiagnostic(key, { reason: "stop_block_limit_exceeded", blocks: baseline.blocks, cwd: input.cwd, currentTree }, dataDir);
      return {};
    }
    incrementTurnBaselineBlocks(key, dataDir);
  }
  // 7. 그 외 미검증 작업 트리 변경 차단(기준선 유지 + 진단 안내)
  return block("[완료 검증 누락] 작업 트리에 미검증 변경이 있으나 완료 검증 게이트(`mcp_hstack_gate_verify_completion`) 통과 영수증이 없습니다. 검증 명령은 파이프·`;`·`||` 없이 단독 또는 `&&`로만 실행하라(예: `node --test`). 검증 명령을 실행하고 완료 검증 도구를 통과한 뒤 응답을 마무리하세요. 검증을 통과했지만 영수증이 없으면 구버전 MCP 서버일 수 있으니 세션을 재시작하라.");
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handleStop(raw));
}
