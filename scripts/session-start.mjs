import { fileURLToPath } from "node:url";
import { runHookCli } from "./core/io.mjs";
import { agyContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { ANCHOR_KO_THINKING, DEFAULT_CONFIG, HAM_MODE_SESSION_CONTEXT, resolveEffectiveHamMode, SESSION_AUTONOMOUS_CONTRACT } from "./governance/constants.mjs";
import { loadProjectConfig } from "./governance/fact-ledger.mjs";
import { formatNativeDoctorDriftNotice } from "./governance/native-harness.mjs";
import { maybeRunThrottledStorageGc } from "./governance/tree-receipt.mjs";
import { inspectTreeSealStatus } from "./loop2/scope.mjs";
export function handleSessionStart(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host ?? HOSTS.ANTIGRAVITY);
  try {
    maybeRunThrottledStorageGc({
      ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
      activeBaselineKey: input.baselineKey || input.conversationId || null,
    });
  } catch {}
  const env = opts.env ?? process.env;
  const isWorker = Boolean(input.rootConversationId && input.conversationId && input.conversationId !== input.rootConversationId);
  const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(input.cwd) };
  const parts = [];
  if (cfg.language === "ko") parts.push(ANCHOR_KO_THINKING);
  parts.push(SESSION_AUTONOMOUS_CONTRACT);
  if (!isWorker && resolveEffectiveHamMode(cfg, env) !== "off") parts.push(HAM_MODE_SESSION_CONTEXT);
  try {
    const driftNotice = formatNativeDoctorDriftNotice({
      root: input.cwd,
      env: opts.env ?? process.env,
      config: cfg,
    });
    if (driftNotice) parts.push(driftNotice);
  } catch {}
  try {
    const st = inspectTreeSealStatus(input.cwd);
    if (st.sealed && st.allHashesMatch) {
      parts.push(`[봉인 상태] .hstack/seal.json 검증 해시 일치(${st.auditableCount}개 모듈) — 개방형 점검 시 실행 실패(Red) 재현 증거 없는 추측성 수정 금지.`);
    }
  } catch {}
  return agyContext(parts.join("\n"));
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli((raw) => handleSessionStart(raw));
}
