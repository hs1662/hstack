// hstack 핵심 거버넌스 상수, 마커, 면제·민감 경로, ReDoS 안전 검사 (단일 진실 공급원)
import { posix } from "node:path";
export const DATA_DIR_ENV = "HSTACK_DATA_DIR";
export const CONFIG_DIR_NAME = ".hstack";
export const CONFIG_FILE_NAME = "config.json";
export const DEFAULT_CONFIG = Object.freeze({ auditMode: "auto", hamMode: "on", language: "ko", proseMode: "advisory", sensitivePaths: [] });
export const MARKERS = Object.freeze({
  PREFLIGHT_VERDICT_PASS: "[사전검토 판정: 진행 가능]",
  PREFLIGHT_VERDICT_CONDITIONAL: "[사전검토 판정: 조건부 진행]",
  PREFLIGHT_VERDICT_REJECT: "[사전검토 판정: 재설계 권고]",
  AUDIT_VERDICT_PASS: "[감사 판정: 통과]",
  AUDIT_VERDICT_FAIL: "[감사 판정: 반려]",
});
export const VERIFICATION_TOOL_NAMES = new Set(["mcp_hstack_gate_verify_completion", "mcp__plugin_hstack_gate__verify_completion", "verify_completion"]);
export const HANDOFF_TOOL_NAMES = new Set(["mcp_hstack_gate_manage_handoff", "mcp__plugin_hstack_gate__manage_handoff", "manage_handoff"]);
export const SQUAD_TOOL_NAMES = new Set(["mcp_hstack_gate_manage_squad", "mcp__plugin_hstack_gate__manage_squad", "manage_squad"]);
export const ULW_TOOL_NAMES = new Set([...SQUAD_TOOL_NAMES, "mcp_hstack_gate_manage_ulw", "mcp__plugin_hstack_gate__manage_ulw", "manage_ulw"]);
export const WRITE_TOOL_NAMES = new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "mcp_agy-fast_fast_apply_edits", "mcp_agy-fast_apply_edits", "Edit", "MultiEdit", "Write", "NotebookEdit"]);
export const READ_TOOL_NAMES = new Set(["read_file", "view_file", "view_file_outline", "view_code_item", "mcp_agy-fast_fast_read_slices", "mcp_agy-fast_read_slices", "mcp_agy-fast_fast_quick_outline", "mcp_agy-fast_quick_outline", "Read"]);
export const RUN_CHECKS_TOOL_NAMES = new Set(["mcp_agy-fast_fast_run_checks", "mcp_agy-fast_run_checks"]);
export const SHELL_TOOL_NAMES = new Set(["run_command", ...RUN_CHECKS_TOOL_NAMES, "Bash", "PowerShell"]);
export const SUBAGENT_TOOL_NAMES = new Set(["invoke_subagent", "Agent", "Task"]);
export const WORKFLOW_TOOL_NAMES = new Set(["run_workflow"]);
export const UI_LABEL_TOOL_NAMES = new Set(["update_steps", "ask_question", "todo_write", "task_create", "task_update", "update_plan", "TodoWrite", "TaskCreate", "TaskUpdate", "AskUserQuestion"]);
export const ALL_HSTACK_MCP_TOOLS = new Set([...VERIFICATION_TOOL_NAMES, ...HANDOFF_TOOL_NAMES, ...ULW_TOOL_NAMES]);
export const DEFAULT_SENSITIVE_PATTERNS = [
  /(^|\/)(auth|oauth|jwt|session|token|crypto|cipher|secret|credential|password|rbac|acl|permission|policy|middleware|guard|gate|sandbox|security|firewall|billing|payment|checkout|wallet|migration|schema)(\/|\.|_|-|$)/i,
  /(^|\/)(scripts\/(?:pre-tool-gate|stop|core\/io|governance\/(?:decide-gate|handoff-store|tree-receipt|fact-ledger|native-harness)|host\/host|hooks\/claude|mcp\/server|loop2|ulw)|skills\/(?:loop2|ham-mode|squad|ulw-dag)|(?:\.claude-plugin\/)?agents\/(?:ham|hstack)-(?:auditor|challenger|agent|worker)|\.hstack\/rules)(\.|\/|$)/i,
  /(^|\/)(\.env|Dockerfile|docker-compose|package\.json|hooks\.json|mcp_config\.json|plugin\.json|\.claude-plugin\/(?:hooks|mcp|plugin)\.json)$/i,
];
export const EXEMPT_DOC_ASSET_RE = /^(?:(?:.+\/)?(?:README(?:\.[a-z-]+)?\.md|CHANGELOG\.md|LICENSE)|docs\/.+\.(?:md|txt|svg|png|jpg|jpeg|webp)|\.audit\/.+|test\/fixtures\/.+)$/i;
export const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"]);
export function isExemptDocOrAssetPath(filePath) {
  if (typeof filePath !== "string") return false;
  const s = filePath.trim().replace(/\\/g, "/");
  if (!s || s.startsWith("/") || /(?:^|\/)\.\.(?:\/|$)/.test(s)) return false;
  const norm = posix.normalize(s).replace(/^\.\//, "");
  return Boolean(norm && !norm.startsWith("/") && !/(?:^|\/)\.\.(?:\/|$)/.test(norm) && EXEMPT_DOC_ASSET_RE.test(norm));
}
export function isReservedName(name) {
  return typeof name !== "string" || !name || RESERVED_KEYS.has(name) || /[\0/\\]/.test(name) || name === "." || name === "..";
}
export function sanitizePlainObject(obj) {
  if (Array.isArray(obj)) return obj.map(sanitizePlainObject);
  if (!obj || typeof obj !== "object") return obj;
  const out = Object.create(null);
  for (const [k, v] of Object.entries(obj)) if (!RESERVED_KEYS.has(k)) out[k] = v && typeof v === "object" ? sanitizePlainObject(v) : v;
  return out;
}
export function isSafeCustomRegex(source) {
  if (typeof source !== "string") return false;
  const src = source.trim();
  if (!src || src.length > 200) return false;
  const groups = [{ q: false, alt: false, adj: false, bars: 0 }];
  let i = 0, unb = 0, opt = 0, anchored = src.startsWith("^"), unbEnd = -1;
  const qLen = (at) => (src[at] === "*" || src[at] === "+" || src[at] === "?" ? (src[at + 1] === "?" ? 2 : 1) : (src[at] === "{" ? (/^\{\d+(?:,\d*)?\}\??/.exec(src.slice(at))?.[0].length ?? 0) : 0));
  const markQ = (at, len, adj) => {
    const q = src.slice(at, at + len);
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(q);
    const isUnb = q[0] === "*" || q[0] === "+" || (m && (m[2] === "" || Number(m[2]) > 50));
    groups[groups.length - 1].q = true;
    if (isUnb) { unb++; unbEnd = at + len; return !adj; }
    opt += q[0] === "?" ? 1 : (m ? Math.max(0, (m[2] === undefined ? Number(m[1]) : Number(m[2])) - Number(m[1])) : 0);
    return true;
  };
  while (i < src.length) {
    const ch = src[i], adj = i === unbEnd;
    if (ch === "\\") { if (/[1-9k]/.test(src[i + 1] ?? "")) return false; i += 2; }
    else if (ch === "[") { i += src[i + 1] === "^" ? 2 : 1; while (i < src.length && src[i] !== "]") i += src[i] === "\\" ? 2 : 1; if (i >= src.length) return false; i++; }
    else if (ch === "(") { groups.push({ q: false, alt: false, adj, bars: 0 }); i += 1 + (/^\?(?::|=|!|<=|<!|<[^<>]+>|[ims-]+:)/.exec(src.slice(i + 1))?.[0].length ?? 0); if (adj) unbEnd = i; continue; }
    else if (ch === ")") {
      if (groups.length === 1) return false;
      const inner = groups.pop(); opt += Math.log2(inner.bars + 1); i++;
      const l = qLen(i);
      if (l > 0) { if (inner.q || inner.alt || !markQ(i, l, inner.adj)) return false; i += l; }
      const outer = groups[groups.length - 1]; outer.q ||= inner.q; outer.alt ||= inner.alt; continue;
    } else if (ch === "|") {
      groups[groups.length - 1].alt = true; groups[groups.length - 1].bars++; i++; unbEnd = -1;
      if (groups.length === 1) { if (unb + (anchored ? 0 : 1) > 2) return false; unb = 0; anchored = src[i] === "^"; }
      continue;
    } else i++;
    const l = qLen(i);
    if (l > 0) { if (!markQ(i, l, adj)) return false; i += l; }
  }
  if (groups.length !== 1 || unb + (anchored ? 0 : 1) > 2 || opt > 16) return false;
  try { new RegExp(src); return true; } catch { return false; }
}
export const RISK_REASON_LABELS = Object.freeze({ sensitive_path: "민감 경로 수정", large_diff: "대규모 변경", multi_file: "다중 파일 수정", destructive_edit: "안전장치·검사 약화 징후", standard: "일반 수정" });
export const HANDOFF_COPY = Object.freeze({
  saved: (id) => `인수인계 스냅샷(${id})을 저장했습니다. 격리 작업원(ham-agent) 위임 시 전달하세요.`,
  noSessionSwitch: "사용자에게 수동 압축이나 대화 교체를 요구하지 말고 격리 작업원 위임으로 자율 해결하세요.",
});
export const ANCHOR_KO_THINKING = '모국어 한국어 사고 및 인간 전문가 일상 한국어 규칙: 모든 내부 추론 문단 첫 문장은 "이 추론과 생각 요약은 반드시 한국어로만 작성한다."로 시작하세요. 한국어로 사고하되 한국어와 한글을 구별하여, 영어 문장·영어 절 추론은 금하고 아라비아 숫자·버전·영문 고유명사·약어·파일명·식별자는 억지 한글 음차 없이 원래 표기 그대로 자연스럽게 쓰세요. 사용자는 코드를 직접 보지 않는 바이브 코더이므로, 최종 응답·진행 단계·도구 요약·질문에서는 요청 없는 개발자 전문 용어·코드 블록·명령어·함수/변수명을 쓰지 말고 비전공자도 한눈에 이해하는 쉬운 일상 한국어로 결과와 의미만 간결하게 설명하세요(명시적 요청 시에만 코드/명령어 제공). 주어·목적어가 생략된 모호한 한국어 지시는 성급히 되묻지 말고 첫 속생각 문단에서 직전 맥락으로 대상과 목표를 스스로 복원하고, 마지막 속생각 문장에서 질문 무게에 맞는 답변 그릇(두세 문장 단문·두괄식 문단·비교 표·번호 절차)과 독립 질문 문단을 먼저 설계하세요. 첫 줄 접대성 맞장구와 끝 줄 고객센터 인사말 없이 첫 문장부터 결론으로 들어가고, 긴 줄표(—)·세미콜론(;)·본문 화살표(→)·줄마다 굵은 라벨 목록·부정 대조("단순히 A가 아니라 B")·영어 직역 어휘·과도한 괄호 영문 병기 대신 마침표와 쉼표 중심의 단정한 한국어 평서문으로 작성하세요.';
export const SESSION_AUTONOMOUS_CONTRACT = "무조작 자율 실행 계약: 고위험 변경은 1배 과금 내장 research(agents/ham-auditor.md 또는 agents/ham-challenger.md 포인터) 또는 self(Workspace: share, agents/ham-agent.md 포인터)로 검증하고, 변경 없는 봉인 트리는 재감사하지 않는다.";
export const HAM_MODE_SESSION_CONTEXT = '[상시 ham-mode 총감독 활성] 별도 호출이 없어도 skills/ham-mode/SKILL.md 기준에 따라 매 요청에서 4가지를 스스로 판단해 자율 수행한다: (1) 위험·대규모 구조 변경은 수정 전 ham-challenger 사전 반론으로 최대 2회 자율 재설계 수렴, (2) 다중 파일 복합 과제·대규모 조사는 skills/squad/SKILL.md(manage_squad / --cli squad) 5대 모델 분업으로 실행하되 1~2개 파일 단순 작업·긴 단일 문서·강결합 단일 난제는 최상위 적합 단일 모델로 직행, (3) 장기 대화(150k 자동 스냅샷·380k --cli relay 세대 교체) 및 격리 작업은 manage_handoff와 ham-agent로 문맥 분리, (4) 점검·마무리는 .hstack/seal.json 무변경 시 0초 수렴하고 변경분은 실물 검증·고위험 ham-auditor 독립 감사·verify_completion 통과로 마감한다. (.hstack/config.json hamMode:"off" 또는 HSTACK_HAM_MODE=off 시 비활성)';
export const HAM_MODE_TURN_REMINDER = "[ham-mode 상시 지휘] 요청의 위험도·복잡도·문맥 길이를 판단해 단독 직행, ham-challenger 사전 반론, squad(skills/squad/SKILL.md) 5대 모델 분업, ham-agent 격리 인계, 봉인 점검·ham-auditor 감사를 자율 적용하라.";
export function resolveEffectiveHamMode(config = DEFAULT_CONFIG, env = process.env) {
  if (String(env?.HSTACK_ULW_WORKER ?? "").trim() === "1") return "off";
  const envVal = String(env?.HSTACK_HAM_MODE ?? "").trim().toLowerCase();
  if (envVal === "off" || envVal === "0" || envVal === "false") return "off";
  if (envVal === "on" || envVal === "1" || envVal === "true") return "on";
  return String(config?.hamMode ?? "on").trim().toLowerCase() === "off" ? "off" : "on";
}
