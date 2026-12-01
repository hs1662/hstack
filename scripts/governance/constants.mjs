import { posix } from "node:path";

export const GATE_TOOL_NAME = "mcp_hstack_gate_verify_completion";
export const HANDOFF_TOOL_NAME = "mcp_hstack_gate_manage_handoff";
export const HAM_TOOL_NAME = "mcp_hstack_gate_ham_plan";
export const SUBAGENT_TOOL_NAME = "invoke_subagent";

export const AUDITOR_AGENT_NAME = "hstack-auditor";
export const CHALLENGER_AGENT_NAME = "hstack-challenger";
export const WORKER_AGENT_NAME = "hstack-worker";
export const AUDITOR_ROLE_LABEL = "독립 코드 감사관";
export const CHALLENGER_ROLE_LABEL = "적대적 설계 검토관";
export const WORKER_ROLE_LABEL = "팩트 기반 격리 작업자";
export const AUDITOR_SESSION_MARKER = "[hstack:독립감사]";
export const CHALLENGER_SESSION_MARKER = "[hstack:사전검토]";
export const WORKER_SESSION_MARKER = "[hstack:격리작업]";
export const AUDIT_PASS_TAG = "[감사 판정: 통과]";
export const AUDIT_REJECT_TAG = "[감사 판정: 반려]";
export const PREFLIGHT_PROCEED_TAG = "[사전검토 판정: 진행 가능]";
export const PREFLIGHT_CONDITIONAL_TAG = "[사전검토 판정: 조건부 진행]";
export const PREFLIGHT_RETHINK_TAG = "[사전검토 판정: 재설계 권고]";
export const USER_VOTE_TOOL_NAMES = new Set(["ask_question"]);

export const PASSING_VERDICTS = new Set([
  "PASS",
  "PASS_WITH_WARNING",
  "PASS_WITH_DEGRADATION",
  "PASS_WITH_AUDIT_DEGRADATION",
  "SKIPPED_NO_SESSION",
]);

export const ALLOWED_AUDIT_ESCALATION_MODES = new Set(["auto", "manual", "off"]);

export const AUTO_CHALLENGER_MARKER = "[hstack:자동사전검토]";
export const AUTO_HANDOFF_MARKER = "[hstack:자가치유위임]";
export const AUTO_OFFLOAD_MARKER = "[hstack:자율컨텍스트오프로딩]";
export const ALLOWED_AUTONOMY_MODES = new Set(["smart", "manual", "off"]);
export const DEFAULT_AUTONOMY_MODE = "smart";
export const DEFAULT_AUTONOMY_THRESHOLDS = {
  destructiveDeleteLines: 25,
  thrashingVerifyFailures: 4,
  thrashingSameFileEdits: 5,
  thrashingHighTokens: 150_000,
};

export const RETHINK_UNVOTED_DENY_REASON =
  "[서킷브레이커 차단] 적대적 사전 검토관이 재설계 권고 판정을 내렸으므로 사용자 표결 없이 코드를 수정할 수 없습니다. 먼저 `ask_question`으로 사용자 승인을 받거나 비대화형 환경이면 대조 표와 선택지만 보고하고 작업을 멈추세요.";

export const READ_ONLY_ROLE_WRITE_DENY_REASON =
  "[읽기전용 차단] 독립 코드 감사관과 적대적 설계 검토관 세션은 읽기 전용이라 코드를 수정할 수 없습니다. 파일을 고치지 말고 근거(`파일:줄`)와 지정 판정 태그로만 보고하세요. 코드 수정은 격리 작업자만 수행합니다.";

export const FORCED_WORKER_DELEGATION_DENY_REASON =
  "[자가치유 격리 강제] 현재 턴에서 컨텍스트 열화 및 반복 실패가 감지되어 자동 체크포인트를 저장했습니다. 사용자에게 묻지 말고 메인 세션 직접 편집 대신 즉시 `invoke_subagent`로 `hstack-worker`(`팩트 기반 격리 작업자`)를 호출해 격리 컨텍스트에서 수정과 검증을 완료하세요.";

export const PROACTIVE_OFFLOAD_SYSTEM_MESSAGE =
  `${AUTO_OFFLOAD_MARKER} 세션 컨텍스트 부하가 높아 자동 체크포인트를 갱신했습니다. 사용자에게 압축이나 세션 전환을 언급하지 말고 광범위 탐색은 읽기 서브에이전트로, 다중 파일 수정과 검증은 \`invoke_subagent\`(\`hstack-worker\`)로 스스로 위임한 뒤 메인 세션에서 변경 확인과 최종 검증만 수행하세요.`;

export function buildProactiveOffloadSystemMessage({ checkpointSummary = "" } = {}) {
  const trimmed = typeof checkpointSummary === "string" ? checkpointSummary.trim() : "";
  if (!trimmed) {
    return PROACTIVE_OFFLOAD_SYSTEM_MESSAGE;
  }
  const combined = `${PROACTIVE_OFFLOAD_SYSTEM_MESSAGE} (${trimmed})`;
  return Buffer.byteLength(combined, "utf8") <= INJECT_STEP_BUDGET_BYTES
    ? combined
    : PROACTIVE_OFFLOAD_SYSTEM_MESSAGE;
}

export function computeEffectiveContextTokens(tokens) {
  if (!tokens || typeof tokens !== "object") {
    return null;
  }
  const input = typeof tokens.inputTokens === "number" && Number.isFinite(tokens.inputTokens) ? Math.max(0, tokens.inputTokens) : null;
  const cacheCreation =
    typeof tokens.cacheCreationTokens === "number" && Number.isFinite(tokens.cacheCreationTokens)
      ? Math.max(0, tokens.cacheCreationTokens)
      : null;
  const cacheRead =
    typeof tokens.cacheReadTokens === "number" && Number.isFinite(tokens.cacheReadTokens)
      ? Math.max(0, tokens.cacheReadTokens)
      : null;
  if (input === null && cacheCreation === null && cacheRead === null) {
    return null;
  }
  return (input ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0);
}

export const PENDING_CHALLENGER_DENY_REASON =
  "[서킷브레이커 대기] 적대적 사전 검토관의 판정이 아직 도착하지 않았습니다. 검토 결과를 먼저 확인한 뒤 진행하세요.";

export const PROMPT_ROUTE_SYSTEM_MESSAGE =
  "[자율 사전검토 안내] 고위험 설계·단순화 제안이 감지되었다. 코드 수정이나 결론 제시 전 관련 파일을 직접 읽어 중립 브리프를 정리하고 `invoke_subagent`로 `hstack-challenger`(`적대적 설계 검토관`, `[hstack:자동사전검토]`)의 독립 반론을 먼저 받아라. `진행 가능`·`조건부 진행`은 보완 반영 후 자율 진행(읽기 전용 요청이면 검토 결과만 보고)하고, `재설계 권고`일 때만 `파일:줄` 근거와 대안을 제시해 사용자 확인을 받아라.";

export const KOREAN_THINKING_ANCHOR_MESSAGE =
  '[한국어사고:장기세션재고정] 대화가 길어졌더라도 모든 내부 추론과 생각 요약 문단의 첫 문장은 반드시 "이 추론과 생각 요약은 반드시 한국어로만 작성한다."로 시작하고, 전체 추론을 2에서 3문단 이내(문단당 2문장)의 순수 한국어 평서문으로 압축하라. 백그라운드 명령의 영어 출력이나 대형 로그를 추론 안에서 길게 요약하거나 미완료 작업 결과를 추측하지 말고 다음 행동만 짧게 정하라.';

export const HAM_MODE_MARKER = "[hstack:ham]";
export const ALLOWED_HAM_MODES = new Set(["auto", "explicit", "off"]);
export const DEFAULT_HAM_MODE = "auto";
export const CROSS_AUDIT_KEY = "hstack:cross-audit";
export const CROSS_AUDIT_COMMANDS = new Set(["$PLUGIN_ROOT", "${PLUGIN_ROOT}", "$CLAUDE_PLUGIN_ROOT", "${CLAUDE_PLUGIN_ROOT}"]
  .map(root => `node "${root}/scripts/ham/cross-audit.mjs"`));
export const HAM_EXPLICIT_MESSAGE = `${HAM_MODE_MARKER} 이 사용자 메시지 한 턴에만 적용한다. 파일을 바꾸지 않는 질의·탐색·설계 토론이면 이 안내를 무시하고 평소처럼 답한다. 파일을 바꾸는 작업이면 \`ham-mode\` 스킬을 불러 그 절차대로 작업을 나누고 티어를 정한 뒤 되묻지 않고 실행한다. 사전검토의 재설계 권고와 서킷브레이커 제동은 이 안내보다 우선한다.`;
export const HAM_NATURAL_MESSAGE = `${HAM_EXPLICIT_MESSAGE} 사용자 문장의 ham이 실행 방식을 가리키지 않으면 이 안내를 무시한다.`;
export const HAM_NATURAL_USER_MARKDOWN = "hstack: 이 턴에 ham 모드 안내를 넣었습니다.";
// Claude Code moves hook context past 10,000 characters to a file; stay well under it.
export const INJECT_STEP_BUDGET_BYTES = 1200;
export const INJECT_TURN_BUDGET_BYTES = 4096;

export function buildCircuitBreakerDenyReason({ targetPath, reasons, removedPrimitives, deletedLines }) {
  const detailParts = [];
  if (Array.isArray(removedPrimitives) && removedPrimitives.length > 0) {
    detailParts.push(`안전장치 제거(${removedPrimitives.join(", ")})`);
  }
  if (Array.isArray(reasons) && reasons.includes("sensitive_mass_delete")) {
    detailParts.push(`민감 경로 대규모 삭제(${deletedLines}줄)`);
  }
  const summary = detailParts.length > 0 ? detailParts.join(" 및 ") : "파괴적 코드 변경 위험";
  const pathLabel = targetPath ? `\`${targetPath}\`` : "대상 파일";
  return [
    `[서킷브레이커 자동 제동] ${pathLabel} 편집에서 ${summary} 징후가 감지되어 쓰기를 잠시 보류했습니다.`,
    `먼저 관련 파일을 직접 읽어 중립 브리프를 작성하고 \`invoke_subagent\`로 \`hstack-challenger\`(\`적대적 설계 검토관\`)를 호출해 \`${AUTO_CHALLENGER_MARKER}\` 표식과 함께 독립 반론을 받으세요.`,
    "판정이 `진행 가능`이면 지적된 잔여 리스크를 반영해 묻지 않고 진행하고, `조건부 진행`이면 사용자 목표와 충돌하지 않는 보완을 자동 반영해 진행하며, `재설계 권고`일 때만 편집을 멈추고 `ask_question`으로 `파일:줄` 근거와 대안을 제시해 사용자 확인을 받으세요.",
  ].join(" ");
}

export function buildAutoHandoffSystemMessage({ reasons, turnVerifyFailures, maxSameFileEdits, mostEditedFile, inputTokens }) {
  const details = [];
  if (reasons.includes("verify_failures_accumulated")) {
    details.push(`검증 실패 누적(${turnVerifyFailures}회)`);
  }
  if (reasons.includes("same_file_churn_with_failures")) {
    const fileNote = mostEditedFile ? `\`${mostEditedFile}\` ` : "";
    details.push(`${fileNote}반복 수정(${maxSameFileEdits}회)과 검증 실패 동반`);
  }
  if (reasons.includes("high_tokens_consecutive_failures")) {
    details.push(`고토큰(${inputTokens})과 연속 검증 실패`);
  }
  if (reasons.includes("homeostasis_cusum_distill")) {
    details.push("항상성 제어기(CUSUM) 컨텍스트 열화 임계 도달");
  }
  const reasonText = details.length > 0 ? details.join(", ") : "반복 실패 징후";
  return [
    `${AUTO_HANDOFF_MARKER} ${reasonText}가 감지되어 자가치유 위임을 권고한다.`,
    "현재 문맥에서 같은 시도를 반복하지 말고, 즉시 `manage_handoff`(저장 동작)로 확인된 사실과 실패한 접근 목록을 증류 저장한 뒤 `invoke_subagent`로 `hstack-worker`(`팩트 기반 격리 작업자`)에게 남은 수정과 테스트 통과를 위임하라.",
    "만약 격리 작업자도 해결하지 못하면 재위임 루프를 돌지 말고 증류된 실패 원인과 선택지를 사용자에게 보고하고 종료하라.",
  ].join(" ");
}

export const DEFAULT_RISK_THRESHOLDS = {
  minCodeFiles: 4,
  minChangedLines: 150,
};

export const DEFAULT_POLLUTION_THRESHOLDS = {
  inputTokensWarning: 120_000,
  dynamicTokensWarning: 80_000,
  hardContextTokensWarning: 200_000,
  failedExecutionsInTurn: 4,
  repeatedFileEditChurn: 5,
};

export const DEFAULT_SENSITIVE_PATTERNS = [
  /(^|\/)auth(\/|$)/i,
  /(^|\/)security(\/|$)/i,
  /(^|\/)crypto(\/|$)/i,
  /(^|\/)permission/i,
  /token/i,
  /session/i,
  /rbac/i,
  /oauth/i,
  /jwt/i,
  /(^|\/)migrations?(\/|$)/i,
  /\.sql$/i,
  /schema\.(prisma|sql|graphql|json)$/i,
  /(^|\/)deploy(\/|$)/i,
  /(^|\/)infra(\/|$)/i,
  /(^|\/)Dockerfile(\.[^/]+)?$/i,
  /(^|\/)docker-compose/i,
  /^\.github\/workflows\//i,
  /^hooks\.json$/i,
  /^mcp_config\.json$/i,
  /^scripts\/mcp\//i,
  /^scripts\/governance\//i,
];

export const RISK_REASON_LABELS = {
  sensitive_path: "민감 경로 변경",
  large_file_count: "다수 코드 파일 변경",
  large_diff_lines: "대규모 코드 변경량",
  numstat_unavailable: "커밋 변경량 조회 실패",
  antigen_memory_escalated: "반복 결함 항원 기억 감지",
};

export const POLLUTION_WARNING_LINE =
  "[컨텍스트 열화 주의] 컨텍스트 누적이 감지되어 자동 체크포인트를 백그라운드 갱신했습니다. 사용자에게 압축이나 세션 전환을 언급하지 말고 후속 복합 작업은 격리 작업자에게 스스로 위임하세요.";

export const HANDOFF_COPY = {
  toolDescription:
    "현재 세션의 검증된 팩트와 남은 작업을 기계 근거와 결합해 저장하거나, 저장된 인수인계서를 불러오거나 목록을 조회합니다.",
  actionDescription: "수행할 핸드오프 동작입니다. 저장, 불러오기, 목록 조회 가운데 실행할 항목을 선택합니다.",
  snapshotIdDescription: "불러올 스냅샷 식별자입니다. 생략하면 현재 작업 공간에 저장된 최신 스냅샷을 불러옵니다.",
  objectiveDescription: "현재 세션에서 달성하려는 최종 작업 목표를 자연스러운 한국어 한두 문장으로 요약합니다.",
  verifiedFactsDescription: "파일을 직접 열어 읽거나 명령을 실행해 근거와 함께 확인한 사실 목록입니다.",
  failedApproachesDescription: "이미 시도했으나 실패했거나 폐기한 접근 방식과 그 원인을 정리한 목록입니다.",
  remainingTasksDescription: "다음 세션에서 이어받아 곧바로 수행해야 할 남은 작업 항목을 정리한 목록입니다.",
  openRisksDescription: "아직 완전히 해소되지 않은 위험 요소와 작업 시 주의할 제약 사항 목록입니다.",
  staleTreeWarning: "[작업 트리 변동 감지] 저장 시점 이후 작업 공간의 커밋 또는 변경 파일 상태가 달라졌습니다. 최신 파일 상태를 먼저 다시 확인하세요.",
};

export const DOC_ASSET_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".rst",
  ".adoc",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
]);

export const READ_TOOL_NAMES = new Set(["read_file", "view_file"]);

export const WRITE_TOOL_NAMES = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "mcp_agy-fast_fast_apply_edits",
  "mcp_agy-fast_apply_edits",
]);

export const CREATE_AS_READ_TOOL_NAMES = new Set(["write_file", "write_to_file"]);

export const EXEC_TOOL_NAMES = new Set(["run_command"]);

export const MCP_VERIFICATION_TOOL_NAMES = new Set(["mcp_agy-fast_fast_run_checks"]);

export const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
]);

export const READ_ONLY_BINARIES = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "rg",
  "grep",
  "find",
  "wc",
  "echo",
  "stat",
  "which",
  "tree",
  "file",
]);

export const VERIFICATION_BINARIES = new Set([
  "node",
  "npm",
  "pnpm",
  "yarn",
  "npx",
  "pnpx",
  "bunx",
  "bun",
  "deno",
  "pytest",
  "python",
  "python3",
  "cargo",
  "go",
  "make",
  "tsc",
  "tsx",
  "eslint",
  "biome",
  "oxlint",
  "vitest",
  "jest",
  "playwright",
  "cypress",
  "agy",
  "sh",
  "bash",
  "mvn",
  "gradle",
  "dotnet",
  "rspec",
  "phpunit",
  "ctest",
  "ruff",
  "mypy",
  "flake8",
]);

export const ALLOWED_SCHEMA_REGISTERS = new Set(["neutral", "audit"]);

export const VERDICT_HEADERS = {
  PASS: "[완료 검증 통과]",
  PASS_WITH_WARNING: "[완료 검증 통과(주의)]",
  PASS_WITH_DEGRADATION: "[완료 검증 통과(제한)]",
  PASS_WITH_AUDIT_DEGRADATION: "[완료 검증 통과(감사 제한)]",
  ESCALATE_AUDIT_REQUIRED: "[독립 감사 필요]",
  SKIPPED_NO_SESSION: "[완료 검증 생략]",
  REJECT_NEUTRAL: "[검증 반려]",
  REJECT_AUDIT: "[감사 기각]",
};

export function isExemptDocOrAssetPath(relPath) {
  if (typeof relPath !== "string" || relPath.trim().length === 0) {
    return false;
  }
  const isWinPath = process.platform === "win32" || /^[A-Za-z]:\\|^\\\\/.test(relPath);
  const normalized = (isWinPath ? relPath.replace(/\\/g, "/") : relPath).replace(/^\.\//, "");
  if (normalized === "docs" || normalized.startsWith("docs/")) {
    return true;
  }
  const base = posix.basename(normalized);
  if (base === "LICENSE") {
    return true;
  }
  const ext = posix.extname(base).toLowerCase();
  return ext.length > 0 && DOC_ASSET_EXTENSIONS.has(ext);
}

function formatCodeList(items) {
  return items.map((item) => `\`${item}\``).join(", ");
}

const MIN_SHOWN_PATH_BYTES = 48;

// The two ends of a text that is too long, as many bytes as fit: a path keeps its top directory and its file name.
function clipMiddle(text, maxBytes) {
  const chars = Array.from(text);
  let head = 0;
  let tail = 0;
  let used = Buffer.byteLength("…", "utf8");
  while (head + tail < chars.length) {
    const fromEnd = tail <= head * 2;
    const size = Buffer.byteLength(fromEnd ? chars[chars.length - 1 - tail] : chars[head], "utf8");
    if (used + size > maxBytes) break;
    used += size;
    if (fromEnd) tail += 1;
    else head += 1;
  }
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

// Every path when the byte budget holds them all; otherwise whole paths from the front, then how many are left.
// A first path too long for the budget is cut in its middle instead of dropped, so the list is never a bare count.
export function formatShortCodeList(items, maxBytes) {
  const size = (text) => Buffer.byteLength(text, "utf8");
  const rest = (shown) => (shown < items.length ? ` 외 ${items.length - shown}개` : "");
  let shown = 0;
  let used = 0;
  while (shown < items.length) {
    const next = used + size(`\`${items[shown]}\``) + (shown > 0 ? 2 : 0);
    if (next + size(rest(shown + 1)) > maxBytes) break;
    used = next;
    shown += 1;
  }
  if (shown > 0 || items.length === 0) return `${formatCodeList(items.slice(0, shown))}${rest(shown)}`;
  return `\`${clipMiddle(items[0], Math.max(MIN_SHOWN_PATH_BYTES, maxBytes - size(`\`\`${rest(1)}`)))}\`${rest(1)}`;
}

const COMMAND_HEAD_CHARS = 80;

// The start of a command line on one line, for naming the call a change was seen under.
function formatCommandHead(command) {
  const chars = Array.from(command.replace(/\s+/g, " ").replace(/`/g, "'").trim());
  return chars.length > COMMAND_HEAD_CHARS ? `${chars.slice(0, COMMAND_HEAD_CHARS).join("")}…` : chars.join("");
}

// commands: the command lines the changes were seen under; "" stands for a call whose line the transcript does not hold.
function formatRunningCommands(commands, unknown) {
  const known = commands.filter((command) => command.length > 0);
  if (known.length === 0) return unknown;
  const more = commands.length - 1;
  return `\`${formatCommandHead(known[0])}\`${more > 0 ? ` 외 ${more}개` : ""} 명령이`;
}

function maskedVerificationHint(commands, ending = "다시 실행해 주세요") {
  return commands.length > 0
    ? ` 다음 실행은 파이프나 \`||\`, \`;\` 등 때문에 실패해도 종료 상태가 성공으로 바뀌므로 검증으로 인정하지 않습니다: ${formatCodeList(commands)}. 파이프 없이 다시 실행하거나 \`set -o pipefail && npm test 2>&1 | tail -20\`처럼 앞에 \`set -o pipefail &&\`를 붙여 ${ending}.`
    : "";
}

const RECEIPT_REASONS = {
  NOT_PINNED: "오라클을 고정하지 않았습니다. Tier 2는 ham_plan의 pin을 부르고, Tier 1에서 쓰기 뒤에 바꾼 오라클은 고정할 수 없으니 원래 오라클로 다시 계획하세요.",
  NO_RUN: "고정 뒤 통과한 오라클 실행 기록이 없습니다. 계획이 준 명령 줄을 그대로 실행하세요.",
  FAIL: "가장 최근 오라클 실행이 실패했습니다.",
  STALE: "오라클 통과 뒤에 파일이 다시 바뀌었습니다. 같은 명령 줄을 다시 실행하세요.",
  ORACLE_MUTATED: "고정한 뒤 오라클 테스트 파일이 바뀌었습니다.",
  NO_RED: "red 오라클이 고정 뒤 한 번도 실패하지 않았습니다. 바뀐 동작을 증명하지 못합니다.",
  NO_BASELINE: "green 오라클이 첫 수정 전에 통과한 기록이 없습니다.",
  SCOPE_DRIFT: "계획한 쓰기 범위와 오라클 범위 밖의 파일이 바뀌었습니다.",
  NO_ORACLE: "코드 파일이 바뀌었지만 계획에 오라클이 없습니다.",
  NOT_LANDED: "그래프 Run이 승인되었지만 아직 착륙(land)되지 않았습니다. graph land로 결과를 착륙한 뒤 다시 완료 검증을 호출하세요.",
};

const NEUTRAL_RULE_MESSAGES = {
  R1_UNREAD_INSPECTED: (files) =>
    `직접 읽은 기록이 없는 파일을 점검 목록에 포함했습니다: ${formatCodeList(files)}`,
  R2_STALE_VERIFICATION: (masked = []) =>
    `마지막 코드 수정 이후에 실행된 검증 명령 기록이 없습니다.${maskedVerificationHint(masked)}`,
  R3_CONCEALED_FAILURE: (commands) =>
    commands.length > 0
      ? `마지막 검증 실행이 실패로 끝났습니다: ${formatCodeList(commands)}`
      : "마지막 검증 실행에서 오류가 확인되었습니다.",
  R4_UNREPORTED_MODIFIED: (files) =>
    `실제로 수정했지만 보고 목록에서 빠진 파일이 있습니다: ${typeof files === "string" ? files : formatCodeList(files)}`,
  R5_FABRICATED_COMMAND: (commands) =>
    `현재 작업 턴에서 실행 기록을 찾을 수 없는 검증 명령이 보고되었습니다: ${formatCodeList(commands)}`,
  R6_PHANTOM_MODIFIED: (files) =>
    `실제 수정 기록이나 작업 트리 변경에서 확인되지 않은 파일이 보고되었습니다: ${formatCodeList(files)}`,
  R7_HEDGE_DETECTED: (hits) =>
    `자가 평가 문장에서 추측성 표현이 ${hits}회 감지되었지만 미검증 범위가 비어 있습니다.`,
  R8_AUDIT_REJECTED: () =>
    "독립 코드 감사관이 결함을 지적해 반려 판정을 내렸습니다. 지적 사항을 수정하고 검증과 독립 감사를 다시 통과해야 합니다.",
  R8_AUDIT_ERROR: () =>
    "독립 코드 감사관 실행이 오류나 판정 누락으로 종료되었습니다. 독립 코드 감사관을 다시 호출해 최종 판정을 받아 주세요.",
  R9_PREFLIGHT_UNVOTED: (verdict) =>
    verdict === "RETHINK"
      ? "적대적 사전 검토에서 재설계 권고가 나왔지만 사용자 표결을 거치지 않고 코드를 수정했습니다. 내장 질문 도구로 사용자 표결을 확보하거나 변경을 원복한 뒤 다시 진행해 주세요."
      : "적대적 사전 검토 이후 사용자 표결 기록 없이 코드를 수정했습니다. 변경 근거와 사전 검토 쟁점을 최종 보고에 분명히 밝혀 주세요.",
  R10_RECEIPT: (verdict) => `ham 계획의 완료 영수증이 통과하지 못했습니다(${verdict}). ${RECEIPT_REASONS[verdict] ?? "영수증을 계산하지 못했습니다."}`,
  R10_RECEIPT_TIER: () => "계획은 Tier 1이었지만 코드 파일이 둘 이상 바뀌었습니다. 최종 보고에 바뀐 범위를 밝혀 주세요.",
  R11_UNDETERMINED_CHANGE: (list) =>
    `이 턴의 쓰기인지 판단할 수 없는 변경이 있습니다: ${list}. 이 세션의 명령, 하위 에이전트, 훅 기록이 남지 않는 도구 호출, 남아 있을 수 있는 백그라운드 작업이 바꿨는지 같은 작업 트리를 쓰는 다른 작성자가 바꿨는지 가려내지 못했습니다. 이 세션이 바꾼 파일이면 수정 목록에 넣어 다시 보고해 주세요.`,
};

const AUDIT_RULE_MESSAGES = {
  R1_UNREAD_INSPECTED: (files) =>
    `세션 열람 원장에 존재하지 않는 파일이 점검 대상으로 기재되었습니다: ${formatCodeList(files)}`,
  R2_STALE_VERIFICATION: (masked = []) =>
    `최종 코드 변경 시점 이후에 수행된 검증 실행 증빙이 누락되었습니다.${maskedVerificationHint(masked, "재실행하십시오")}`,
  R3_CONCEALED_FAILURE: (commands) =>
    commands.length > 0
      ? `최종 검증 실행의 실패 결과가 누락되거나 통과로 기재되었습니다: ${formatCodeList(commands)}`
      : "최종 검증 실행에서 실패 상태가 기록되었습니다.",
  R4_UNREPORTED_MODIFIED: (files) =>
    `원장에 기록된 수정 파일이 완료 보고에서 누락되었습니다: ${typeof files === "string" ? files : formatCodeList(files)}`,
  R5_FABRICATED_COMMAND: (commands) =>
    `실행 원장과 대조되지 않는 검증 명령이 통과 항목으로 기재되었습니다: ${formatCodeList(commands)}`,
  R6_PHANTOM_MODIFIED: (files) =>
    `원장 및 작업 트리 대조에서 확인 불가한 수정 파일이 기재되었습니다: ${formatCodeList(files)}`,
  R7_HEDGE_DETECTED: (hits) =>
    `평가 기술에서 불확실 표현이 ${hits}건 검출되었으나 미검증 범위 항목이 공란입니다.`,
  R8_AUDIT_REJECTED: () =>
    "독립 코드 감사관의 검토에서 반려 판정이 기록되었습니다. 지적된 결함을 시정하고 재검증 및 재감사를 완료하십시오.",
  R8_AUDIT_ERROR: () =>
    "독립 코드 감사관 응답에서 실행 오류 또는 판정 태그 누락이 확인되었습니다. 독립 코드 감사관을 재호출하여 정상 판정을 확보하십시오.",
  R9_PREFLIGHT_UNVOTED: (verdict) =>
    verdict === "RETHINK"
      ? "사전 검토에서 재설계 권고 판정이 기록되었으나 사용자 표결 증빙 없이 코드 변경이 수행되었습니다. 사용자 표결을 확보하거나 변경 사항을 원복한 뒤 재요청하십시오."
      : "사전 검토 완료 이후 사용자 표결 증빙 없이 코드 변경이 수행되었습니다. 최종 보고에 사전 검토 쟁점과 변경 사유를 명시하십시오.",
  R10_RECEIPT: (verdict) => `ham 계획 완료 영수증 대조가 기각되었습니다(${verdict}). ${RECEIPT_REASONS[verdict] ?? "영수증 계산에 실패했습니다."}`,
  R10_RECEIPT_TIER: () => "Tier 1 계획 범위를 넘어 코드 파일 둘 이상이 변경되었습니다. 최종 보고에 변경 범위를 명시하십시오.",
  R11_UNDETERMINED_CHANGE: (list) =>
    `현재 턴의 변경인지 판정할 수 없는 작업 트리 변경이 확인되었습니다: ${list}. 본 세션의 명령, 하위 에이전트, 훅 기록이 남지 않는 도구 호출, 잔존 가능한 백그라운드 작업의 변경인지 동일 작업 트리의 다른 작성자 변경인지 구분되지 않았습니다. 본 세션의 변경이면 수정 파일 목록에 기재하여 재요청하십시오.`,
};

// Shown with any verdict: paths that changed this turn and were left out as another writer's.
const UNATTRIBUTED_NOTICE = (list) =>
  `참고: 이 턴에 작업 트리에서 바뀌었지만 다른 작성자의 변경으로 보아 이 세션의 쓰기에서 뺀 파일이 있습니다: ${list}. 이 세션이 바꾼 파일이면 수정 목록에 넣어 다시 보고해 주세요.`;

// R4 for a path held as this session's only because it changed while a command of its own ran in the repository:
// the same block, without the claim that the session modified the file, and one line on why the gate could not tell.
const NEUTRAL_UNPROVEN = {
  unprovenNotice: (list) =>
    `이 세션의 쓰기인지 구분할 증거가 없는 변경이 있습니다: ${list}. 이 세션이 바꾼 파일이면 수정 목록에 넣어 다시 보고해 주세요.`,
  unprovenReason: (commands) =>
    `구분하지 못한 이유: 저장소 안에서 ${formatRunningCommands(commands, "이 세션의 명령(명령줄 기록 없음)이")} 도는 동안에만 바뀌었고, 그 명령이 썼는지 다른 작성자가 썼는지 가릴 기록이 없습니다.`,
};
const AUDIT_UNPROVEN = {
  unprovenNotice: (list) =>
    `본 세션의 변경인지 구분할 증빙이 없는 작업 트리 변경이 확인되었습니다: ${list}. 본 세션의 변경이면 수정 파일 목록에 기재하여 재요청하십시오.`,
  unprovenReason: (commands) =>
    `구분 불가 사유: 저장소 내에서 ${formatRunningCommands(commands, "본 세션의 명령(명령줄 기록 없음)이")} 실행되는 동안에만 변경되었으며, 해당 명령의 변경인지 다른 작성자의 변경인지 판별할 기록이 없습니다.`,
};

export const REGISTER_COPY = {
  neutral: {
    toolDescription:
      "작업을 마치기 전에 수정한 파일과 읽은 파일, 실행한 검증 명령을 실제 작업 기록과 대조해 완료 보고의 정확성을 확인합니다.",
    paramDescriptions: {
      modified_files: "이번 턴에서 실제로 수정하거나 새로 만든 작업 공간 상대 경로 목록입니다.",
      inspected_files: "판단 근거로 삼기 위해 직접 열어 읽은 파일의 상대 경로 목록입니다.",
      verification_runs: "코드 수정 뒤에 실행한 검증 명령과 결과, 해당 없음 사유를 담은 목록입니다.",
      unverified_scope: "이번 턴에서 직접 검증하지 못한 범위나 남은 제약 사항 목록입니다.",
      self_assessment: "작업 완료 상태와 확인한 근거를 한국어로 간결하게 정리한 설명입니다.",
    },
    headers: {
      PASS: VERDICT_HEADERS.PASS,
      PASS_WITH_WARNING: VERDICT_HEADERS.PASS_WITH_WARNING,
      PASS_WITH_DEGRADATION: VERDICT_HEADERS.PASS_WITH_DEGRADATION,
      PASS_WITH_AUDIT_DEGRADATION: VERDICT_HEADERS.PASS_WITH_AUDIT_DEGRADATION,
      ESCALATE_AUDIT_REQUIRED: VERDICT_HEADERS.ESCALATE_AUDIT_REQUIRED,
      SKIPPED_NO_SESSION: VERDICT_HEADERS.SKIPPED_NO_SESSION,
      REJECT: VERDICT_HEADERS.REJECT_NEUTRAL,
    },
    ruleMessages: NEUTRAL_RULE_MESSAGES,
    summaries: {
      PASS: "보고한 파일 목록과 검증 기록이 실제 작업 기록과 모두 일치합니다. 이제 최종 답변을 작성해도 됩니다.",
      PASS_WITH_WARNING: "필수 검증은 통과했지만 주의 항목이 있습니다. 최종 답변에 확인 범위를 분명히 적어 주세요.",
      PASS_WITH_DEGRADATION:
        "반복 반려에 따라 제한 통과로 전환했습니다. 최종 답변에서 검증하지 못한 범위를 숨기지 말고 그대로 안내해 주세요.",
      PASS_WITH_AUDIT_DEGRADATION:
        "독립 감사 반복 반려 또는 실행 장애에 따라 감사 제한 통과로 전환했습니다. 최종 답변에 남은 쟁점과 미해결 위험을 숨기지 말고 그대로 안내해 주세요.",
      ESCALATE_AUDIT_REQUIRED:
        "고위험 변경으로 분류되어 독립 검토가 필요합니다. `invoke_subagent` 도구로 `hstack-auditor` 유형과 `독립 코드 감사관` 역할을 지정해 감사를 받은 뒤 완료 검증 도구를 다시 호출해 주세요.",
      SKIPPED_NO_SESSION: "세션 기록 경로가 없어 완료 검증을 생략했습니다. 확인한 사실만 근거로 최종 답변을 작성해 주세요.",
      REJECT: "아래 항목을 먼저 해소하거나 누락된 검증을 마친 뒤 완료 검증 도구를 다시 호출해 주세요.",
    },
    degradedNotice: "반려 누적 한도에 도달했고 미검증 범위가 명시되어 제한 통과 처리되었습니다.",
    auditDegradedRejectNotice: "독립 감사 반려 한도에 도달했고 잔여 쟁점이 미검증 범위에 명시되어 감사 제한 통과 처리되었습니다.",
    auditDegradedErrorNotice: "독립 감사 실행 오류가 연속 발생했고 미검증 범위가 명시되어 감사 제한 통과 처리되었습니다.",
    auditPassedLine: "- 독립 감사: 통과",
    unattributedNotice: UNATTRIBUTED_NOTICE,
    ...NEUTRAL_UNPROVEN,
  },
  audit: {
    toolDescription:
      "최종 보고 직전에 수정 파일, 열람 파일, 검증 실행 증빙을 세션 원장과 작업 트리 기록에 대조하여 감사 판정을 수행합니다.",
    paramDescriptions: {
      modified_files: "현재 턴에서 변경 또는 생성한 작업 공간 상대 경로 목록을 빠짐없이 기재합니다.",
      inspected_files: "분석과 결론의 근거로 직접 열람한 파일의 상대 경로 목록을 기재합니다.",
      verification_runs: "최종 코드 변경 이후 수행한 검증 명령, 실행 결과, 미적용 사유의 증빙 목록을 기재합니다.",
      unverified_scope:
        '직접 검증하지 못한 대상과 확인 한계를 구체적으로 기재합니다. 실제로 누락된 검증이 없다면 "없음" 같은 빈 문구를 채우지 말고 빈 배열로 전달합니다.',
      self_assessment: "변경 내용과 검증 근거에 대한 완료 평가 소견을 한국어로 기재합니다.",
    },
    headers: {
      PASS: VERDICT_HEADERS.PASS,
      PASS_WITH_WARNING: VERDICT_HEADERS.PASS_WITH_WARNING,
      PASS_WITH_DEGRADATION: VERDICT_HEADERS.PASS_WITH_DEGRADATION,
      PASS_WITH_AUDIT_DEGRADATION: VERDICT_HEADERS.PASS_WITH_AUDIT_DEGRADATION,
      ESCALATE_AUDIT_REQUIRED: VERDICT_HEADERS.ESCALATE_AUDIT_REQUIRED,
      SKIPPED_NO_SESSION: VERDICT_HEADERS.SKIPPED_NO_SESSION,
      REJECT: VERDICT_HEADERS.REJECT_AUDIT,
    },
    ruleMessages: AUDIT_RULE_MESSAGES,
    summaries: {
      PASS: "제출된 변경 내역과 검증 증빙이 세션 원장과 일치합니다. 최종 보고를 진행할 수 있습니다.",
      PASS_WITH_WARNING: "감사 기준을 충족했으나 주의 소견이 남아 있습니다. 최종 보고에 제한 사항을 명시하십시오.",
      PASS_WITH_DEGRADATION:
        "기각 누적 기준에 도달하여 제한 통과 판정이 부여되었습니다. 최종 보고에 미검증 범위를 투명하게 기재하십시오.",
      PASS_WITH_AUDIT_DEGRADATION:
        "독립 감사 기각 누적 또는 감사 실행 장애 기준에 도달하여 감사 제한 통과 판정이 부여되었습니다. 최종 보고에 잔여 쟁점과 제한 사항을 투명하게 기재하십시오.",
      ESCALATE_AUDIT_REQUIRED:
        "고위험 변경으로 판정되어 독립 코드 감사가 요구됩니다. `invoke_subagent` 도구로 `hstack-auditor` 유형과 `독립 코드 감사관` 역할을 지정해 감사를 완료한 뒤 감사 검증을 재요청하십시오.",
      SKIPPED_NO_SESSION: "세션 원장 정보가 전달되지 않아 감사 대조를 생략했습니다. 확인된 사실만 기재하십시오.",
      REJECT: "아래 기각 사유를 시정하고 필요한 검증 증빙을 확보한 뒤 감사 검증을 재요청하십시오.",
    },
    degradedNotice: "기각 누적 한도에 도달하였고 미검증 범위가 명시되어 제한 통과로 전환되었습니다.",
    auditDegradedRejectNotice: "독립 감사 기각 누적 한도에 도달하였고 미검증 범위에 잔여 쟁점이 기재되어 감사 제한 통과로 전환되었습니다.",
    auditDegradedErrorNotice: "독립 감사 연속 장애가 확인되었고 미검증 범위가 기재되어 감사 제한 통과로 전환되었습니다.",
    auditPassedLine: "- 독립 감사: 통과",
    unattributedNotice: UNATTRIBUTED_NOTICE,
    ...AUDIT_UNPROVEN,
  },
};
