// 계층 3 훅: UI 도구(update_steps, ask_question 등) 한국어 라벨 강제 (2회 거부 후 교착 방지 캡)
import { fileURLToPath } from "node:url";
import { defaultDataDir, runHookCli } from "./core/io.mjs";
import { analyzeUiLabel, extractUiLabels } from "./core/guard.mjs";
import { formatPreToolResponse, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { UI_LABEL_TOOL_NAMES } from "./governance/constants.mjs";
import { loadProjectConfig } from "./governance/fact-ledger.mjs";
import { resetSessionFieldIfPresent, updateSessionState } from "./governance/handoff-store.mjs";
const MAX_UI_DENIES = 2;
export function handlePreToolUse(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const cfg = loadProjectConfig(input.cwd);
  if (cfg.language !== "ko" || !UI_LABEL_TOOL_NAMES.has(input.toolName) && !UI_LABEL_TOOL_NAMES.has(input.rawToolName)) {
    return formatPreToolResponse({ decision: "allow" }, input.host);
  }
  const labels = extractUiLabels(input.toolName, input.toolArgs);
  const bad = labels.filter((label) => analyzeUiLabel(label).status === "drifted");
  const dataDir = opts.dataDir ?? defaultDataDir();
  if (!bad.length) {
    if (input.conversationId) {
      try { resetSessionFieldIfPresent(input.conversationId, "uiDenyCount", 0, dataDir); } catch {}
    }
    return formatPreToolResponse({ decision: "allow" }, input.host);
  }
  let denyCount = 0;
  if (input.conversationId) {
    try {
      const st = updateSessionState(input.conversationId, (prev) => {
        prev.uiDenyCount = Number(prev.uiDenyCount ?? 0) + 1;
        denyCount = prev.uiDenyCount;
        return prev;
      }, dataDir);
      denyCount = st?.uiDenyCount ?? denyCount;
    } catch {}
  }
  if (denyCount > MAX_UI_DENIES) return formatPreToolResponse({ decision: "allow" }, input.host);
  return formatPreToolResponse({
    decision: "deny",
    reason: `[한국어 UI 라벨 위반] 사용자 화면 라벨은 자연스러운 한국어로 작성해야 합니다. 수정 대상: ${bad.slice(0, 3).map((s) => `"${s.slice(0, 50)}"`).join(", ")}`,
  }, input.host);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handlePreToolUse(raw), { failClosedDeny: true, host: HOSTS.ANTIGRAVITY });
}
