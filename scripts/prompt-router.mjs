// 계층 3 훅: PreInvocation / UserPromptSubmit 라우터 (구문 의도 분류기 P1-4/P2-5, /compact 리셋 P2-6, 선저장 체크포인트 P2-7)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { agyContext, claudeContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import {
  ANCHOR_KO_THINKING, buildProactiveOffloadMessage, DEFAULT_CONFIG, MARKERS,
} from "./governance/constants.mjs";
import {
  loadProjectConfig, readGitLedger, readLatestTranscriptContext, readTurnLedger,
} from "./governance/fact-ledger.mjs";
import {
  readAutoCheckpoint, readSessionState, resetSessionContextAfterCompact,
  saveAutoCheckpoint, updateSessionPollutionState,
} from "./governance/handoff-store.mjs";
import { detectHamTrigger } from "./ham/plan.mjs";
// P1-4 & P2-5: 단순 대화·감사·설명·상태 질의(26건 전원 false)와 복합 코드 작업(25건 전원 true)을 정확히 구분하는 구문 의도 분류기
const PURE_GREETING_THANKS_RE = /^(?:안녕(?:하세요|하십니까)?|하이|헬로|hi|hello|hey|thanks?|thank you|thx|고마워|고맙습니다|감사(?:해|합니다)|수고|정리\s*고마워|좋아|알겠어|오케이|ok(?:ay)?)\b/i;
const THANKS_PRAISE_RE = /(?:^|\s)(?:thanks|thank you|고마워|감사합니다|잘\s*됐네|looks\s+good)(?:\s|[.!?,]|$)/i;
const INFO_QUERY_RE = /(?:가\s*뭐야|이\s*뭐야|가\s*뭐죠|이\s*뭐죠|무슨\s*뜻|어떻게\s*동작|설명해\s*줘|알려\s*줘|방법이\s*궁금|상태\s*어때|통과했어\?|뭐\s*하는지\s*설명|뭔지\s*알려|\bwhat\s+(?:does|is|are|'s)\b|\bexplain\s+how\b|\bhow\s+do\s+i\b|\bwhat's\s+the\s+difference\b)/i;
const POLITE_WORK_REQUEST_RE = /(?:고쳐\s*줘|고쳐\s*줄\s*수\s*있어|바꿔\s*줘|만들어\s*줘|지워\s*줘|옮겨\s*줘|손봐\s*줘|잡아\s*줘|짜\s*줘|해결해\s*줘|연결해\s*줘|\bcould\s+you\s+(?:fix|repair|update|refactor|rewrite|implement|optimize|rename|delete|create|convert|port)\b)/i;
const WORK_ACTION_RE = /\b(?:investigate|repair|fix|rewrite|refactor|implement(?:ing)?|port|rename|delete|remove|create|convert|optimize|migrate|debug|patch|wire\s+up|update\s+all|make\s+the\s+tests?\s+pass|write\s+tests?|review\s+and\s+repair)\b|(?:고쳐|수정해|구현해|리팩터링해|리팩토링해|원인을\s*찾아서|해결해|다시\s*짜|새로\s*만들|모두\s*바꿔|전부\s*이름\s*바꿔|옮겨\s*줘|잡아\s*줘|통과하게\s*만들|손봐\s*줘|빠르게\s*만들|만들어서\s*연결|지워\s*줘|바꿔\s*줘|추가해|제거해|작성해|고쳐줄|implementing\s*해줘)/i;
const HIGH_RISK_PREFLIGHT_RE = /(?:(?:^|\s)\/(?:hstack:)?preflight\b|안전장치\s*제거|게이트\s*(?:끄|비활성|제거)|전면\s*(?:교체|재작성|리팩터링)|아키텍처\s*교체)/i;
export function shouldAutoOffloadTurn(prompt) {
  if (typeof prompt !== "string") return false;
  const s = prompt.trim();
  if (!s || s.length < 4) return false;
  if (POLITE_WORK_REQUEST_RE.test(s)) return true;
  if (PURE_GREETING_THANKS_RE.test(s) && !WORK_ACTION_RE.test(s)) return false;
  if (THANKS_PRAISE_RE.test(s) && !WORK_ACTION_RE.test(s)) return false;
  if (INFO_QUERY_RE.test(s) && !POLITE_WORK_REQUEST_RE.test(s)) return false;
  return WORK_ACTION_RE.test(s);
}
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
  const parts = [];
  if (cfg.language === "ko") parts.push(ANCHOR_KO_THINKING);
  // P2-6: 트랜스크립트 최신 유효 토큰을 세션 캐시보다 우선 적용하고 /compact 감지 시 즉시 리셋
  let state = input.conversationId ? readSessionState(input.conversationId, dataDir) : null;
  if (input.transcriptPath && input.conversationId) {
    const latest = readLatestTranscriptContext(input.transcriptPath);
    if (latest) {
      if (latest.compacted) {
        state = resetSessionContextAfterCompact(input.conversationId, latest.effectiveContextTokens, dataDir);
      } else if (latest.usage) {
        state = updateSessionPollutionState(input.conversationId, latest.usage, {
          dataDir, config: cfg, firstContextTokens: latest.firstContextTokens, stepIndex: latest.latestStepIndex,
        });
      }
    }
  }
  // 선제 오프로딩 판정 + P2-7 실제 디스크 자동 체크포인트 선저장
  const warnLimit = Math.floor(cfg.contextHardLimit * (cfg.contextWarnRatio ?? 0.7));
  const eff = Number(state?.effectiveContextTokens ?? 0);
  const dyn = Number(state?.dynamicContextTokens ?? 0);
  const highContext = Boolean(state?.pollutionAlert) || eff >= warnLimit || dyn >= Math.floor(cfg.contextDynamicLimit * 0.8);
  if (cfg.proactiveOffload && highContext && shouldAutoOffloadTurn(prompt)) {
    const git = readGitLedger(input.cwd);
    let ckpt = null;
    if (cfg.autoCheckpoint) {
      const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd) : null;
      ckpt = saveAutoCheckpoint({
        cwd: input.cwd, gitRoot: git.gitRoot, gitLedger: git, ledger, sessionState: state,
        objective: prompt, conversationId: input.conversationId, host: input.host, dataDir: opts.dataDir ?? null,
      });
    }
    if (!ckpt) ckpt = readAutoCheckpoint({ cwd: input.cwd, gitRoot: git.gitRoot, dataDir: opts.dataDir ?? null });
    const branchInfo = git.branch ? `브랜치 ${git.branch}@${git.head || "-"}` : "";
    const tokInfo = eff > 0 ? `유효 ${Math.round(eff / 1000)}k` : "";
    const summary = [branchInfo, tokInfo].filter(Boolean).join(", ");
    parts.push(buildProactiveOffloadMessage(summary, Boolean(ckpt)));
  }
  if (HIGH_RISK_PREFLIGHT_RE.test(prompt)) {
    parts.push(`${MARKERS.SUBAGENT_PREFLIGHT} 고위험 설계·안전장치 변경 요청이다. 코드를 고치기 전에 \`invoke_subagent\`로 \`hstack-challenger\` 사전 검토를 받는다. 판정이 진행 가능 또는 조건부 진행이면 지적 사항을 반영해 진행하고, 재설계 권고이면 \`ask_question\` 표결 전까지 고치지 않는다.`);
  }
  if (detectHamTrigger(prompt)) {
    parts.push(`${MARKERS.HAM_ACTIVE} ham-mode 자율 실행이 요청되었습니다. 먼저 \`mcp_hstack_gate_ham_plan\`으로 계획을 수립하고 오라클 검증을 고정하세요.`);
  }
  const combined = parts.join("\n");
  return input.host === HOSTS.CLAUDE ? claudeContext("UserPromptSubmit", combined) : agyContext(combined);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePreInvocation(raw));
}
