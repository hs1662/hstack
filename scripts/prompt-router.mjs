// 계층 3 훅: PreInvocation / UserPromptSubmit 라우터 (한국어 사고 규칙, 고위험 사전 검토 지시, Doctor 탐침)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { agyContext, claudeContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { ANCHOR_KO_THINKING, DEFAULT_CONFIG, HAM_MODE_TURN_REMINDER, resolveEffectiveHamMode } from "./governance/constants.mjs";
import { buildDiscourseBlueprintHint } from "./core/guard.mjs";
import { findLastUserInputStepIndex, loadProjectConfig, readTurnLedger } from "./governance/fact-ledger.mjs";
import { readTurnBaseline, replaceTurnBaseline } from "./governance/tree-receipt.mjs";
import { inspectTreeSealStatus, isAuditOrBugHuntPrompt } from "./loop2/scope.mjs";
import { runDeclarativeRules } from "./loop2/evaluator.mjs";
const EXPLICIT_PREFLIGHT_SLASH_RE = /(?:^|\s)\/(?:hstack:)?preflight\b/i;
const EXPLICIT_LOOP2_SLASH_RE = /(?:^|\s)\/(?:hstack:)?loop2\b/i;
const EXPLICIT_HANDOFF_SLASH_RE = /(?:^|\s)\/(?:hstack:)?handoff\b/i;
const EXPLICIT_SQUAD_RE = /(?:^|\s)\/?(?:hstack:)?(?:squad|ulw-dag|dag-ulw|mass-ulw)\b|squad(?:로|\s*출동|\s*가동|\s*실행)|5대\s*모델\s*(?:분업|합동)/i;
const EXPLICIT_HAM_MODE_RE = /(?:^|\s)\/?(?:hstack:)?(?:ham-mode|ham-agent)\b|통합\s*작업\s*지휘|다중\s*(?:모델|작업원)\s*(?:병렬|그래프)/i;
const HIGH_RISK_PREFLIGHT_RE = /(?:안전장치\s*제거|게이트\s*(?:끄|비활성|제거)|전면\s*(?:교체|재작성|리팩터링)|아키텍처\s*교체)/i;
export function handlePreInvocation(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const env = opts.env ?? process.env;
  const isWorker = Boolean(input.rootConversationId && input.conversationId && input.conversationId !== input.rootConversationId);
  const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
  const prompt = input.prompt ?? "";
  // Doctor 라이브 탐침 응답
  if (prompt.includes("[hstack:doctor-probe]")) {
    const line = "[hstack:doctor-ok]";
    return input.host === HOSTS.CLAUDE ? claudeContext("UserPromptSubmit", line) : agyContext(line);
  }
  if (input.host === HOSTS.ANTIGRAVITY && input.baselineKey && input.invocationNum === 0) {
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
  if (cfg.language === "ko") {
    parts.push(ANCHOR_KO_THINKING);
    if (prompt.trim()) {
      let ctxHint = "";
      if (input.transcriptPath) {
        try {
          const prev = readTurnLedger(input.transcriptPath, input.cwd, { dataDir });
          if (prev?.available) {
            const bits = [];
            if (prev.modifiedFiles.length) bits.push(`최근 수정 ${prev.modifiedFiles.length}건`);
            if (prev.failedVerifyCommands.length) bits.push(`직전 검증 실패 ${prev.failedVerifyCommands.length}건`);
            ctxHint = bits.join(", ");
          }
        } catch {}
      }
      parts.push(buildDiscourseBlueprintHint(prompt, ctxHint));
    }
  }
  if (!isWorker && resolveEffectiveHamMode(cfg, env) !== "off") {
    parts.push(HAM_MODE_TURN_REMINDER);
  }
  const challengerRef = input.host === HOSTS.CLAUDE
    ? "`Agent`(`ham-challenger`)"
    : "`invoke_subagent`(`TypeName: \"research\"`, 프롬프트에 `agents/ham-challenger.md` 포인터 명시 또는 `ham-challenger`)";
  if (EXPLICIT_PREFLIGHT_SLASH_RE.test(prompt)) {
    parts.push(`사전 반론 검토 요청(\`ham-mode\` 내장 구 \`/preflight\` 호환)이다. 코드를 고치기 전에 ${challengerRef} 반론 검토를 받는다. 재설계 권고 판정이 나오면 사용자에게 묻지 말고 반론의 \`파일:줄\` 결함을 반영해 더 안전한 최소 변경안으로 재설계한 뒤 2라운드 재검토로 수렴해 구현한다.`);
  } else if (HIGH_RISK_PREFLIGHT_RE.test(prompt)) {
    parts.push(`고위험 설계·안전장치 변경 요청이다. 코드를 고치기 전에 ${challengerRef} 사전 검토를 받는다. 진행 가능 또는 조건부 진행이면 지적 사항을 반영해 진행하고, 재설계 권고이면 반론을 수용해 최대 2라운드 자율 재설계로 수렴한다.`);
  }
  if (EXPLICIT_LOOP2_SLASH_RE.test(prompt)) {
    parts.push("변경분 정밀 수렴·봉인 점검 요청(`ham-mode` 내장 구 `/loop2` 호환)이다. `skills/ham-mode/SKILL.md`의 마감 봉인 절차에 따라 `server.mjs --cli loop2 dry-run` 확인 뒤 `run`으로 무변경 0초 수렴 또는 변경분 점검을 실행하고, 수정이 있으면 `verify_completion`으로 완료 영수증을 마감한다.");
  }
  if (EXPLICIT_HANDOFF_SLASH_RE.test(prompt)) {
    parts.push("기억 인수인계·격리 위임 요청(`ham-mode` 내장 구 `/handoff` 호환)이다. `skills/ham-mode/SKILL.md` 절차에 따라 `manage_handoff`(또는 `server.mjs --cli handoff|relay`)로 검증된 사실을 저장·복원하고 격리 실행은 `ham-agent`에게 위임한다.");
  }
  if (EXPLICIT_SQUAD_RE.test(prompt)) {
    parts.push("정예 합동 분업(`/squad`) 요청이다. `skills/squad/SKILL.md` 절차에 따라 `manage_squad`(또는 `server.mjs --cli squad`) 및 `ham-agent` 작업원으로 5대 모델 파레토 최적 배정, 외부 옆자리 임시 작업방 격리, `genius-harness` 실물 검문, 타사 교차 검수, 단일 직렬 합류까지 일괄 수행한다.");
  }
  if (EXPLICIT_HAM_MODE_RE.test(prompt)) {
    parts.push("상시 총괄 지휘(`/ham-mode`) 요청이다. `skills/ham-mode/SKILL.md` 헌법에 따라 사전 반론(`ham-challenger`), 5대 모델 분업(`skills/squad/SKILL.md`, `manage_squad` / `server.mjs --cli squad`) 또는 단일 직행, 격리 위임(`ham-agent`), 봉인 점검 및 독립 감사(`ham-auditor`)를 자율 지휘한다.");
  }
  if (isAuditOrBugHuntPrompt(prompt)) {
    try {
      const st = inspectTreeSealStatus(input.cwd);
      if (st.sealed) {
        const rules = runDeclarativeRules(st.repoRoot);
        if (st.allHashesMatch && rules.passed) {
          parts.push(`[봉인 무결성 판정: 변경 0건] 현재 저장소의 감사 대상 모듈(${st.auditableCount}개) SHA-256 해시가 검증 봉인(.hstack/seal.json)과 100% 일치하고 선언적 불변식 규칙(${rules.totalRules}건)도 전원 통과 상태다. 추측성 가설·이론적 우려·방어 코드 덧대기·미용 리팩터링을 결함으로 보고하거나 봉인 코드를 수정하는 것은 금지된다. 실제 테스트/명령 실행에서 즉시 실패(exit != 0)하는 재현 증거가 없으면 파일을 건드리지 말고, 사용자에게는 해시·명령어·내부 수치 나열 없이 "마지막 정밀 검사 이후 바뀐 부분이 없고 모든 기능과 안전장치가 정상 작동하여 더 손볼 곳이 없다"는 결론만 비전공자 눈높이의 쉬운 일상 한국어로 간결하게 답하고 종결하라.`);
        } else {
          const driftedText = st.driftedFiles.length ? st.driftedFiles.join(", ") : "없음";
          parts.push(`[봉인 변경 감지] 봉인(.hstack/seal.json) 이후 해시가 변경된 모듈: [${driftedText}] (규칙 위반 ${rules.violations.length}건). 무변경 봉인 모듈에 대한 추측성 지적은 금지하고 변경된 모듈과 1-hop 연결 경로의 실제 재현 결함만 점검하라.`);
        }
      }
    } catch {}
  }
  const combined = parts.join("\n");
  return input.host === HOSTS.CLAUDE ? claudeContext("UserPromptSubmit", combined) : agyContext(combined);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePreInvocation(raw));
}
