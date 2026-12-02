// 계층 3 훅: PostInvocation (한국어 응답 비중 점검)
import { fileURLToPath } from "node:url";
import { runHookCli } from "./core/io.mjs";
import { analyzeField, isExplicitForeignRequest } from "./core/guard.mjs";
import { agyContext, claudeContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { DEFAULT_CONFIG } from "./governance/constants.mjs";
import { loadProjectConfig, readTurnLedger } from "./governance/fact-ledger.mjs";
export function handlePostInvocation(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
  if (cfg.language !== "ko" || !input.transcriptPath) return {};
  const ledger = readTurnLedger(input.transcriptPath, input.cwd);
  if (!ledger?.available || !ledger.lastPlannerReply || isExplicitForeignRequest(ledger.lastUserPrompt)) return {};
  const check = analyzeField("content", ledger.lastPlannerReply);
  if (check.status !== "drifted") return {};
  const msg = "[한국어 응답 점검] 방금 응답에서 영어 문장 비중이 높게 감지되었습니다. 다음 단계부터 자연스러운 한국어로 유지하세요.";
  return input.host === HOSTS.CLAUDE ? claudeContext("PostInvocation", msg) : agyContext(msg);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePostInvocation(raw));
}
