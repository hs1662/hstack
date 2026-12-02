// 계층 3 훅: PreInvocation / UserPromptSubmit 라우터 (한국어 사고 규칙, 고위험 사전 검토 지시, Doctor 탐침)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { agyContext, claudeContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { ANCHOR_KO_THINKING, DEFAULT_CONFIG } from "./governance/constants.mjs";
import { findLastUserInputStepIndex, loadProjectConfig } from "./governance/fact-ledger.mjs";
import { readTurnBaseline, replaceTurnBaseline } from "./governance/tree-receipt.mjs";
const HIGH_RISK_PREFLIGHT_RE = /(?:(?:^|\s)\/(?:hstack:)?preflight\b|안전장치\s*제거|게이트\s*(?:끄|비활성|제거)|전면\s*(?:교체|재작성|리팩터링)|아키텍처\s*교체)/i;
export function handlePreInvocation(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
  const prompt = input.prompt ?? "";
  // Doctor 라이브 탐침 응답
  if (prompt.includes("[hstack:doctor-probe]")) {
    const line = "[hstack:doctor-ok]";
    return input.host === HOSTS.CLAUDE ? claudeContext("UserPromptSubmit", line) : agyContext(line);
  }
  if (input.host === HOSTS.ANTIGRAVITY && input.baselineKey && input.invocationNum === 0) {
    const isWorker = Boolean(input.rootConversationId && input.conversationId && input.conversationId !== input.rootConversationId);
    if (!isWorker) {
      try {
        const turnKey = input.transcriptPath ? findLastUserInputStepIndex(input.transcriptPath) : null;
        const cur = readTurnBaseline(input.baselineKey, dataDir);
        if (!cur.exists || (turnKey !== null && cur.turnKey !== turnKey)) {
          replaceTurnBaseline(input.baselineKey, input.cwd, dataDir, { turnKey, force: true });
        }
      } catch {}
    }
  }
  const parts = [];
  if (cfg.language === "ko") parts.push(ANCHOR_KO_THINKING);
  if (HIGH_RISK_PREFLIGHT_RE.test(prompt)) {
    parts.push("고위험 설계·안전장치 변경 요청이다. 코드를 고치기 전에 `invoke_subagent`로 `hstack-challenger` 사전 검토를 받는다. 판정이 진행 가능 또는 조건부 진행이면 지적 사항을 반영해 진행하고, 재설계 권고이면 `ask_question` 표결 전까지 고치지 않는다.");
  }
  const combined = parts.join("\n");
  return input.host === HOSTS.CLAUDE ? claudeContext("UserPromptSubmit", combined) : agyContext(combined);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePreInvocation(raw));
}
