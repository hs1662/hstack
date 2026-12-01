// hstack 핵심 거버넌스 상수, 마커, 임계치, 다항식 ReDoS·예약어 방어, 메시지 정책 (단일 진실 공급원)
export const DATA_DIR_ENV = "HSTACK_DATA_DIR";
export const CONFIG_DIR_NAME = ".hstack";
export const CONFIG_FILE_NAME = "config.json";
export const LEGACY_CONFIG_PATHS = [".hstack-gate.json", ".hstack-guard.json"];
export const DEFAULT_CONFIG = Object.freeze({
  auditMode: "auto", language: "ko",
  tokenLimit: 120_000, contextHardLimit: 200_000, contextDynamicLimit: 100_000, contextWarnRatio: 0.7,
  thrashingWindowMin: 20, thrashingFailureLimit: 2, thrashingGateDenyLimit: 2,
  circuitBreakerWindow: 4, sensitivePaths: [], autoCheckpoint: true, proactiveOffload: true,
});
export const MARKERS = Object.freeze({
  SUBAGENT_AUDIT: "[hstack:독립감사]",
  SUBAGENT_PREFLIGHT: "[hstack:사전검토]",
  SUBAGENT_AUTO_PREFLIGHT: "[hstack:자동사전검토]",
  SUBAGENT_WORKER: "[hstack:격리작업]",
  AUTO_OFFLOAD: "[hstack:자율컨텍스트오프로딩]",
  FORCED_DELEGATION: "[hstack:강제격리위임]",
  AUTO_CHECKPOINT: "[hstack:자동체크포인트]",
  THRASHING_ALERT: "[hstack:스래싱경보]",
  PREFLIGHT_VERDICT_PASS: "[사전검토 판정: 진행 가능]",
  PREFLIGHT_VERDICT_CONDITIONAL: "[사전검토 판정: 조건부 진행]",
  PREFLIGHT_VERDICT_REJECT: "[사전검토 판정: 재설계 권고]",
  AUDIT_VERDICT_PASS: "[감사 판정: 통과]",
  AUDIT_VERDICT_FAIL: "[감사 판정: 보완 필요]",
  HAM_ACTIVE: "[hstack:ham]",
});
export const AUTO_PREFLIGHT_MARKER = MARKERS.SUBAGENT_AUTO_PREFLIGHT;
export const AUDIT_MARKER = MARKERS.SUBAGENT_AUDIT;
export const WORKER_MARKER = MARKERS.SUBAGENT_WORKER;
export const PREFLIGHT_PASS_VERDICTS = [MARKERS.PREFLIGHT_VERDICT_PASS, MARKERS.PREFLIGHT_VERDICT_CONDITIONAL];
export const VERIFICATION_TOOL_NAMES = new Set([
  "mcp_hstack_gate_verify_completion", "mcp__plugin_hstack_gate__verify_completion", "verify_completion",
]);
export const MCP_VERIFICATION_TOOL_NAMES = VERIFICATION_TOOL_NAMES;
export const HANDOFF_TOOL_NAMES = new Set([
  "mcp_hstack_gate_manage_handoff", "mcp__plugin_hstack_gate__manage_handoff", "manage_handoff",
]);
export const HAM_TOOL_NAMES = new Set([
  "mcp_hstack_gate_ham_plan", "mcp__plugin_hstack_gate__ham_plan", "ham_plan",
]);
export const WRITE_TOOL_NAMES = new Set([
  "edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "mcp_agy-fast_fast_apply_edits", "mcp_agy-fast_apply_edits", "Edit", "Write", "NotebookEdit",
]);
export const READ_TOOL_NAMES = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item", "mcp_agy-fast_fast_read_slices",
  "mcp_agy-fast_fast_quick_outline", "Read",
]);
export const SHELL_TOOL_NAMES = new Set([
  "run_command", "mcp_agy-fast_fast_run_checks", "Bash", "PowerShell",
]);
export const SUBAGENT_TOOL_NAMES = new Set(["invoke_subagent", "Agent", "Task"]);
export const UI_LABEL_TOOL_NAMES = new Set([
  "update_steps", "ask_question", "todo_write", "task_create", "task_update", "update_plan",
  "TodoWrite", "TaskCreate", "TaskUpdate", "AskUserQuestion",
]);
export const ALL_HSTACK_MCP_TOOLS = new Set([...VERIFICATION_TOOL_NAMES, ...HANDOFF_TOOL_NAMES, ...HAM_TOOL_NAMES]);
export const DEFAULT_SENSITIVE_PATTERNS = [
  /(^|\/)(auth|oauth|jwt|session|token|crypto|cipher|secret|credential|password|rbac|acl|permission|policy|middleware|guard|gate|sandbox|security|firewall|billing|payment|checkout|wallet|migration|schema)(\/|\.|_|-|$)/i,
  /(^|\/)(scripts\/pre-tool-gate|scripts\/governance\/decide-gate|scripts\/governance\/handoff-store|scripts\/host\/|scripts\/mcp\/server)(\.|\/|$)/i,
  /(^|\/)(\.env|Dockerfile|docker-compose|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|hooks\.json|mcp_config\.json)$/i,
];
export const EXEMPT_DOC_ASSET_RE = /(^|\/)(README(\.[a-z-]+)?\.md|CHANGELOG\.md|LICENSE|docs\/.+\.(md|txt|svg|png|jpg|jpeg|webp)|\.audit\/.+|test\/fixtures\/.+)$/i;
export const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"]);
export const RESERVED_SEGMENTS = new Set(["__proto__", "prototype", "constructor", "..", "."]);
export function isExemptDocOrAssetPath(filePath) {
  return typeof filePath === "string" && EXEMPT_DOC_ASSET_RE.test(filePath.replace(/\\/g, "/"));
}
export function isReservedName(name) {
  return typeof name !== "string" || !name || RESERVED_KEYS.has(name) || /[\0/\\]/.test(name) || name === "." || name === "..";
}
export function sanitizePlainObject(obj) {
  if (Array.isArray(obj)) return obj.map((v) => sanitizePlainObject(v));
  if (!obj || typeof obj !== "object") return obj;
  const out = Object.create(null);
  for (const [k, v] of Object.entries(obj)) {
    if (RESERVED_KEYS.has(k)) continue;
    out[k] = v && typeof v === "object" ? sanitizePlainObject(v) : v;
  }
  return out;
}
// ReDoS 방어: 선형 그룹 스캔으로 star-height>=2, 역참조, 인접 무제한 반복, 다항식 차수>2, 선택지 폭발을 차단한다.
const GROUP_PREFIX_RE = /^\?(?::|=|!|<=|<!|<[^<>]+>|[ims-]+:)/;
const MAX_POLY_DEGREE = 2;
const MAX_OPT_REPEATS = 16;
function quantifierAt(src, at) {
  const ch = src[at];
  if (ch === "*" || ch === "+" || ch === "?") return src[at + 1] === "?" ? 2 : 1;
  if (ch === "{") {
    const m = /^\{\d+(?:,\d*)?\}\??/.exec(src.slice(at));
    return m ? m[0].length : 0;
  }
  return 0;
}
function quantifierCost(src, at, len) {
  const q = src.slice(at, at + len);
  if (q.startsWith("*") || q.startsWith("+")) return { unbounded: 1, optional: 0 };
  if (q.startsWith("?")) return { unbounded: 0, optional: 1 };
  const m = /^\{(\d+)(?:,(\d*))?\}/.exec(q);
  if (!m) return { unbounded: 0, optional: 0 };
  if (m[2] === "") return { unbounded: 1, optional: 0 };
  const lo = Number(m[1]), hi = m[2] === undefined ? lo : Number(m[2]);
  return { unbounded: hi > 50 ? 1 : 0, optional: Math.max(0, hi - lo) };
}
export function isSafeCustomRegex(source) {
  if (typeof source !== "string") return false;
  const trimmed = source.trim();
  if (!trimmed || trimmed.length > 200) return false;
  const groups = [{ quantified: false, alternation: false, adjacent: false, bars: 0 }];
  let i = 0, unbounded = 0, optional = 0, anchored = trimmed.startsWith("^"), unboundedEnd = -1;
  const altFits = () => unbounded + (anchored ? 0 : 1) <= MAX_POLY_DEGREE;
  const markQ = (at, len, adjacent) => {
    groups[groups.length - 1].quantified = true;
    const cost = quantifierCost(trimmed, at, len);
    unbounded += cost.unbounded; optional += cost.optional;
    if (cost.unbounded === 0) return true;
    unboundedEnd = at + len;
    return !adjacent;
  };
  while (i < trimmed.length) {
    const ch = trimmed[i], adjacent = i === unboundedEnd;
    if (ch === "\\") {
      if (/[1-9k]/.test(trimmed[i + 1] ?? "")) return false;
      i += 2;
    } else if (ch === "[") {
      i += 1; if (trimmed[i] === "^") i += 1;
      while (i < trimmed.length && trimmed[i] !== "]") i += trimmed[i] === "\\" ? 2 : 1;
      if (i >= trimmed.length) return false;
      i += 1;
    } else if (ch === "(") {
      groups.push({ quantified: false, alternation: false, adjacent, bars: 0 });
      i += 1 + (GROUP_PREFIX_RE.exec(trimmed.slice(i + 1))?.[0].length ?? 0);
      unboundedEnd = adjacent ? i : unboundedEnd;
      continue;
    } else if (ch === ")") {
      if (groups.length === 1) return false;
      const inner = groups.pop();
      optional += Math.log2(inner.bars + 1);
      i += 1;
      const len = quantifierAt(trimmed, i);
      if (len > 0) {
        if (inner.quantified || inner.alternation || !markQ(i, len, inner.adjacent)) return false;
        i += len;
      }
      const outer = groups[groups.length - 1];
      outer.quantified ||= inner.quantified; outer.alternation ||= inner.alternation;
      continue;
    } else if (ch === "|") {
      groups[groups.length - 1].alternation = true; groups[groups.length - 1].bars += 1; i += 1;
      unboundedEnd = -1;
      if (groups.length === 1) {
        if (!altFits()) return false;
        unbounded = 0; anchored = trimmed[i] === "^";
      }
      continue;
    } else { i += 1; }
    const len = quantifierAt(trimmed, i);
    if (len > 0) { if (!markQ(i, len, adjacent)) return false; i += len; }
  }
  if (groups.length !== 1 || !altFits() || optional > MAX_OPT_REPEATS) return false;
  try { new RegExp(trimmed); return true; } catch { return false; }
}
export function computeEffectiveContextTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  const input = num(usage.input_tokens ?? usage.inputTokens ?? 0);
  const cacheCreation = num(usage.cache_creation_tokens ?? usage.cache_creation_input_tokens ?? usage.cacheCreationTokens ?? 0);
  const cacheRead = num(usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? 0);
  return input + cacheCreation + cacheRead;
}
export function computeUncachedInputTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  return num(usage.input_tokens ?? usage.inputTokens ?? 0)
    + num(usage.cache_creation_tokens ?? usage.cache_creation_input_tokens ?? usage.cacheCreationTokens ?? 0);
}
// 호환 별칭 및 표준 정책 문구 (사용자 전가 "새 세션" 지시 0건)
export const RISK_REASON_LABELS = Object.freeze({
  sensitive_path: "민감 경로 수정", large_diff: "대규모 변경", multi_file: "다중 파일 수정",
  destructive_edit: "안전장치·검사 약화 징후", standard: "일반 수정",
});
export const REGISTER_COPY = Object.freeze({
  ko: { anchor: "이 턴의 추론, 진행 단계, 도구 요약, 최종 응답은 모두 자연스러운 한국어로 유지하세요." },
  neutral: { anchor: "Keep reasoning, step labels, and responses consistent with the configured language." },
});
export const HANDOFF_COPY = Object.freeze({
  saved: (id) => `인수인계 스냅샷(${id})을 저장했습니다. 현재 세션의 격리 작업자(hstack-worker)에게 위임할 때 그대로 전달하세요.`,
  autoSaved: (id) => `자동 체크포인트(${id})를 갱신했습니다. 격리 작업자(hstack-worker)에 최신 팩트와 남은 작업을 전달해 이어가세요.`,
  noSessionSwitch: "사용자에게 세션 교체나 수동 압축을 요구하지 말고 격리 작업자(hstack-worker) 위임으로 자율 해결하세요.",
});
export function buildForcedDelegationMessage(reasons = [], hasCheckpoint = false) {
  const cause = reasons.length ? ` (${reasons.join(", ")})` : "";
  const ckptNote = hasCheckpoint
    ? "자동 체크포인트(auto-checkpoint.json)를 최신 상태로 저장했습니다."
    : "현재 작업 트리의 검증된 팩트와 남은 작업을 요약해 전달하세요.";
  return [
    `[hstack:자가치유위임] ${MARKERS.FORCED_DELEGATION} 스래싱·문맥 오염이 감지되어${cause} 현재 세션에서의 직접 코드 수정과 쓰기 셸 실행을 차단합니다.`,
    `${ckptNote} 즉시 \`invoke_subagent\`로 \`hstack-worker\` 격리 작업자를 호출해 수정과 검증을 위임하세요.`,
    "사용자에게 `/compact`나 수동 세션 교체를 요청하지 말고 작업자 위임으로 스스로 해결하세요.",
  ].join(" ");
}
export function buildProactiveOffloadMessage(summary = "", hasCheckpoint = false) {
  const detail = summary ? ` (${summary})` : "";
  const ckptNote = hasCheckpoint
    ? "자동 체크포인트를 갱신했습니다(auto-checkpoint.json)."
    : "핵심 팩트와 수정 대상 범위를 추려 격리 작업자 프롬프트에 직접 전달하세요.";
  return [
    `${MARKERS.AUTO_OFFLOAD} 컨텍스트 부하가 높아 복합 코드 작업을 현재 세션에서 직접 수행하면 정확도가 떨어집니다${detail}.`,
    `${ckptNote} 탐색·구현·테스트는 \`invoke_subagent\`로 \`research\` 또는 \`hstack-worker\` 격리 작업자에게 선제 오프로딩하고, 메인 세션에서는 최종 확인과 보고만 수행하세요.`,
    "사용자에게 `/compact`나 세션 교체를 요구하지 마세요.",
  ].join(" ");
}
export function buildPollutionWarningLine(hasCheckpoint = false) {
  return hasCheckpoint
    ? `${MARKERS.AUTO_CHECKPOINT} 문맥 부하가 임계치에 도달해 자동 체크포인트를 백그라운드 갱신했습니다(auto-checkpoint.json). 후속 작업은 \`invoke_subagent\`(\`hstack-worker\`)로 자율 위임하세요.`
    : `${MARKERS.THRASHING_ALERT} 문맥 부하가 임계치에 도달했습니다. 후속 작업은 \`invoke_subagent\`(\`hstack-worker\`)로 자율 위임해 문맥 오염을 차단하세요.`;
}
export const ANCHOR_KO_THINKING = [
  "모국어 한국어 사고 규칙: 모든 내부 추론 문단 첫 문장은 \"이 추론과 생각 요약은 반드시 한국어로만 작성한다.\"로 시작하고, 진행 단계·도구 요약·최종 응답을 자연스러운 한국어로 유지하세요.",
].join("\n");
