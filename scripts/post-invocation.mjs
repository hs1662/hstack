// 계층 3 훅: PostInvocation (한국어 사고·응답 비중, 인간 전문가 문체 및 답변 구성 비차단 점검)
import { fileURLToPath } from "node:url";
import { runHookCli } from "./core/io.mjs";
import {
  analyzeDiscourseStructure, analyzeField, analyzeHumanProse, formatDiscourseFeedback,
  formatProseFeedback, isExplicitForeignRequest, resolveEffectiveProseMode,
} from "./core/guard.mjs";
import { agyContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { DEFAULT_CONFIG } from "./governance/constants.mjs";
import { loadProjectConfig, readTurnLedger } from "./governance/fact-ledger.mjs";
export function handlePostInvocation(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  if (input.host === HOSTS.CLAUDE) return {};
  const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
  if (cfg.language !== "ko" || !input.transcriptPath) return {};
  const ledger = readTurnLedger(input.transcriptPath, input.cwd, opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {});
  if (!ledger?.available) return {};
  const msgs = [];
  if (ledger.lastPlannerThinking) {
    const thinkCheck = analyzeField("thinking", ledger.lastPlannerThinking);
    if (thinkCheck.status === "drifted") {
      msgs.push("[한국어 사고 점검] 방금 내부 추론에서 영어 문장 비중이 높게 감지되었습니다. 속생각은 영어 문장 대신 한국어 문장으로 사고하되(숫자·영문 고유명사·약어·식별자 표기는 그대로 허용), 마지막 문장에서 답변 그릇을 먼저 설계하세요.");
    }
  }
  if (ledger.lastPlannerReply && !isExplicitForeignRequest(ledger.lastUserPrompt)) {
    const check = analyzeField("content", ledger.lastPlannerReply);
    if (check.status === "drifted") {
      msgs.push("[한국어 응답 점검] 방금 응답에서 영어 문장 비중이 높게 감지되었습니다. 다음 단계부터 자연스러운 한국어로 유지하세요.");
    }
    const proseMode = resolveEffectiveProseMode(cfg, ledger.lastUserPrompt, opts.env ?? process.env);
    if (proseMode !== "off") {
      const prose = analyzeHumanProse(ledger.lastPlannerReply, { prompt: ledger.lastUserPrompt });
      if (prose.status === "slop_detected") msgs.push(formatProseFeedback(prose, { blocking: false }));
      const structure = analyzeDiscourseStructure(ledger.lastPlannerReply, { prompt: ledger.lastUserPrompt });
      if (structure.status === "structure_needs_polish") msgs.push(formatDiscourseFeedback(structure, { blocking: false }));
    }
  }
  return msgs.length ? agyContext(msgs.join("\n")) : {};
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePostInvocation(raw));
}
