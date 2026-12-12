// 계층 2 거버넌스: 위험도 분류기, 파괴적 편집 탐지기, 완료 검증 게이트(R1~R9), 네이티브 영수증 결합
import { posix } from "node:path";
import { DEFAULT_CONFIG, DEFAULT_SENSITIVE_PATTERNS, isExemptDocOrAssetPath, isSafeCustomRegex, MARKERS, RISK_REASON_LABELS } from "./constants.mjs";
import { normalizeRelPath } from "../core/io.mjs";

const DESTRUCTIVE = [
  { id: "try_catch_removed", test: (t, r) => /\btry\s*\{/.test(t) && !/\btry\s*\{/.test(r) },
  { id: "auth_check_removed", test: (t, r) => /\b(authorize|authenticate|requireAuth|isAdmin|checkPermission|verifyToken)\b/.test(t) && !/\b(authorize|authenticate|requireAuth|isAdmin|checkPermission|verifyToken)\b/.test(r) },
  { id: "test_skip_added", test: (t, r) => !/\.(?:skip|only)\s*\(/.test(t) && /\.(?:skip|only)\s*\(/.test(r) },
  { id: "lint_disable_added", test: (t, r) => !/(?:@ts-ignore|@ts-nocheck|eslint-disable)/.test(t) && /(?:@ts-ignore|@ts-nocheck|eslint-disable)/.test(r) },
];
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i;
const RED_REASON_RE = /(?:expected|red|tdd|의도|회귀|실패\s*테스트|failing\s*test)/i;
const ENV_PREFIX_RE = /^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)+/i;

export function isSensitivePath(filePath, customPatterns = []) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const norm = posix.normalize(filePath.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (isExemptDocOrAssetPath(norm)) return false;
  const list = [...DEFAULT_SENSITIVE_PATTERNS, ...(Array.isArray(customPatterns) ? customPatterns.filter(isSafeCustomRegex).map((s) => new RegExp(s, "i")) : [])];
  return list.some((re) => re.test(norm));
}
export function detectDestructiveEdit({ target = "", replacement = "", filePath = "", customSensitivePatterns = [] } = {}) {
  const t = String(target ?? ""), r = String(replacement ?? ""), signals = DESTRUCTIVE.filter((p) => p.test(t, r)).map((p) => p.id);
  const tL = t ? t.split("\n").length : 0, rL = r ? r.split("\n").length : 0;
  if (isSensitivePath(filePath, customSensitivePatterns) && tL >= 60 && rL < tL * 0.4) signals.push("sensitive_mass_delete");
  return { detected: signals.length > 0, signals };
}
export function classifyRisk({ modifiedFiles = [], diffStatLines = 0, customSensitivePatterns = [], destructiveSignals = [] } = {}) {
  const nonExempt = modifiedFiles.filter((f) => !isExemptDocOrAssetPath(f));
  const sensitiveHits = nonExempt.filter((f) => isSensitivePath(f, customSensitivePatterns));
  const reasons = [...(sensitiveHits.length ? ["sensitive_path"] : []), ...(destructiveSignals.length ? ["destructive_edit"] : []), ...(diffStatLines >= 250 ? ["large_diff"] : []), ...(nonExempt.length >= 6 ? ["multi_file"] : [])];
  const tier = (sensitiveHits.length || destructiveSignals.length) ? "TIER_0" : ((diffStatLines >= 250 || nonExempt.length >= 6) ? "TIER_1" : (nonExempt.length ? "TIER_2" : "TIER_EXEMPT"));
  return { tier, reasons, reasonLabels: reasons.map((r) => RISK_REASON_LABELS[r] ?? r), sensitiveHits, nonExemptFiles: nonExempt };
}
const normCmd = (c) => String(c ?? "").trim().replace(/\s+/g, " ");
function cmdKeys(cmd) {
  const full = normCmd(cmd);
  if (!full) return [];
  const keys = new Set([full, normCmd(full.replace(ENV_PREFIX_RE, ""))]);
  for (const s of full.split(/\s*&&\s*/)) {
    const n = normCmd(s);
    if (n && !/^cd\s+/i.test(n)) { keys.add(n); keys.add(normCmd(n.replace(ENV_PREFIX_RE, ""))); }
  }
  return [...keys].filter(Boolean);
}
const matchesVerify = (claimed, exec) => { const ek = cmdKeys(exec), ck = cmdKeys(claimed); return ck.length > 0 && (ck.every((k) => ek.includes(k)) || ek.includes(normCmd(claimed))); };

export function decideVerificationGate({ claim = {}, ledger = null, gitLedger = null, baselineChangedFiles = [], fingerprintUnavailable = false, config = DEFAULT_CONFIG, testInfra = null } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config ?? {}) }, root = gitLedger?.gitRoot || ledger?.cwd || process.cwd();
  const normList = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((f) => normalizeRelPath(f, root)).filter(Boolean))];
  const claimedMod = normList(claim.modified_files), claimedIns = normList(claim.inspected_files);
  const runs = Array.isArray(claim.verification_runs) ? claim.verification_runs : [];
  const ledgerMod = normList(ledger?.modifiedFiles ?? []), baseNonEx = normList(baselineChangedFiles).filter((f) => !isExemptDocOrAssetPath(f));
  const actualMod = normList([...ledgerMod, ...(gitLedger?.allDirtyFiles ?? []), ...baselineChangedFiles]);
  const actualIns = normList(ledger?.inspectedFiles ?? []);
  const actualVerify = ledger?.verificationCommands ?? [], actualFail = ledger?.failedVerifyCommands ?? [];
  const violations = [], add = (rule, message) => violations.push({ rule, message });

  if (String(claim.self_assessment ?? "").trim().length < 5) add("R1", "self_assessment에 확인한 근거와 완료 상태를 구체적으로 작성해야 합니다.");
  const reqMod = [...new Set([...ledgerMod, ...baseNonEx, ...(fingerprintUnavailable ? normList(gitLedger?.allDirtyFiles ?? []).filter((f) => !isExemptDocOrAssetPath(f)) : [])])];
  const unrep = reqMod.filter((f) => !claimedMod.includes(f));
  if (unrep.length) add("R2", `실제 수정된 파일이 modified_files에서 누락되었습니다: ${unrep.slice(0, 8).join(", ")}`);
  else if (fingerprintUnavailable && ledger?.available && ledger.lastWriteStepIndex >= 0 && !claimedMod.length) add("R2", "셸 변경 명령이 실행되었으나 modified_files가 비어 있습니다.");
  if (ledger?.available || gitLedger?.available) {
    const fab = claimedMod.filter((f) => !actualMod.includes(f));
    if (fab.length) add("R3", `실제 변경 기록에 없는 파일이 modified_files에 포함되었습니다: ${fab.slice(0, 8).join(", ")}`);
  }
  const nonExMod = [...new Set([...reqMod, ...claimedMod])].filter((f) => !isExemptDocOrAssetPath(f));
  if (nonExMod.length && !claimedIns.length && !ledger?.turnWorkerCompleted) add("R4", "코드 수정 근거로 직접 열람한 파일을 inspected_files에 기재해야 합니다.");
  if (ledger?.available && !ledger?.turnWorkerCompleted && claimedIns.length) {
    const unins = claimedIns.filter((f) => !actualIns.includes(f) && !actualMod.includes(f));
    if (unins.length) add("R4", `inspected_files에 실제 열람 기록이 없는 파일이 포함되었습니다: ${unins.slice(0, 5).join(", ")}`);
  }
  const isRedRun = (r) => nonExMod.length > 0 && nonExMod.every((f) => TEST_FILE_RE.test(f)) && (r?.outcome === "expected_fail" || r?.outcome === "fail") && RED_REASON_RE.test(String(r?.reason_if_na ?? ""));
  const hasPass = runs.some((r) => r?.outcome === "pass" && String(r.command ?? "").trim());
  const hasRed = runs.some(isRedRun);
  const hasNa = runs.some((r) => r?.outcome === "not_applicable" && String(r.reason_if_na ?? "").trim().length >= 5);

  if (nonExMod.length) {
    if (ledger !== null && !ledger.available) add("R5", "트랜스크립트 원장을 읽을 수 없어 검증 실행 기록을 대조할 수 없습니다.");
    if (!hasPass && !hasNa && !hasRed) add("R5", "코드 수정 후 실행한 검증 명령(outcome: 'pass') 또는 구체적 해당 없음 사유가 필요합니다.");
    if (ledger?.available && hasPass && !actualVerify.length) add("R5", "보고된 검증 명령의 실제 통과 실행 기록이 현재 턴 트랜스크립트에서 확인되지 않았습니다.");
    if (ledger?.available && !hasPass && hasRed && !actualFail.length) add("R5", "의도적 실패 테스트(expected_fail) 보고 시 실제 실패 기록이 필요합니다.");
    if (ledger?.available && hasPass && actualVerify.length) {
      const claimedPass = runs.filter((r) => r?.outcome === "pass" && String(r.command ?? "").trim()).map((r) => normCmd(r.command));
      const unmatched = claimedPass.filter((c) => !actualVerify.some((p) => matchesVerify(c, p.command)));
      if (unmatched.length) add("R5", `보고된 검증 명령의 실제 통과 실행 기록이 일치하지 않습니다: ${unmatched.slice(0, 4).join(", ")}`);
    }
    if (ledger?.available) {
      const lastFail = Number.isFinite(Number(ledger.lastFailedVerifyStepIndex)) ? Number(ledger.lastFailedVerifyStepIndex) : -1;
      if (hasPass && lastFail >= 0 && lastFail >= (ledger.lastVerifyStepIndex ?? -1)) add("R6", "마지막 검증 명령 실행이 실패했습니다. 실패 원인을 수정하고 검증을 다시 통과시키세요.");
      if (ledger.lastWriteStepIndex >= 0 && hasPass && ledger.lastVerifyStepIndex >= 0 && ledger.lastVerifyStepIndex < ledger.lastWriteStepIndex) add("R6", "마지막 파일 수정 이후 검증 명령을 재실행하지 않았습니다. 최종 수정 뒤 검증을 다시 실행하세요.");
    }
  }
  if (runs.some((r) => r?.outcome === "fail" && !isRedRun(r))) add("R7", "실패(fail) 상태인 검증 항목이 남아 있습니다.");
  if (nonExMod.length && !hasPass && !hasRed && hasNa && testInfra?.detected) add("R8", `테스트 인프라(${testInfra.runners.join(", ")})가 감지되었습니다. 실제 검증을 실행하세요.`);
  const risk = classifyRisk({ modifiedFiles: nonExMod, diffStatLines: gitLedger?.diffStatLines ?? 0, customSensitivePatterns: cfg.sensitivePaths, destructiveSignals: ledger?.destructiveSignals ?? [] });
  const needAudit = cfg.auditMode === "always" || (cfg.auditMode !== "off" && (risk.tier === "TIER_0" || risk.tier === "TIER_1"));
  if (needAudit && nonExMod.length && ledger?.available) {
    if (ledger.auditVerdict !== "pass") add("R9", `고위험(${risk.tier}: ${risk.reasonLabels.join(", ")}) 변경은 독립 감사관의 '${MARKERS.AUDIT_VERDICT_PASS}' 판정이 필요합니다.`);
    else if (ledger.lastWriteStepIndex >= 0 && ledger.lastAuditStepIndex >= 0 && ledger.lastAuditStepIndex < ledger.lastWriteStepIndex) add("R9", "마지막 파일 수정 이후 독립 감사관 재감사를 받지 않았습니다.");
  }
  const passed = violations.length === 0;
  const verificationMode = hasPass ? "pass" : (hasRed ? "expected_fail" : (hasNa ? "not_applicable" : "none"));
  const receiptText = passed ? `[완료 검증 통과] 위험 등급 ${risk.tier}, 수정 ${claimedMod.length}건, 검증 ${runs.length}건 확인 완료.` : `[완료 검증 반려] 위반 ${violations.length}건:\n${violations.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}`;
  return { passed, tier: risk.tier, risk, violations, verificationMode, receiptText };
}
export function applyNativeVerificationToDecision(decision, nativeRes) {
  if (!nativeRes || nativeRes.skipped) return decision;
  if (nativeRes.passed && nativeRes.nativeReceipt) {
    const nr = nativeRes.nativeReceipt;
    return {
      ...decision,
      nativeGate: { backend: nr.backend, diffGuardClean: nr.diffGuardClean, revertProved: nr.revertProved, receiptHash: nr.receiptHash, receiptId: nr.receiptId, policyHash: nr.policyHash },
      receiptText: `${decision.receiptText} [네이티브 검증: diffGuardClean=${nr.diffGuardClean}, revertProved=${nr.revertProved}, receiptHash=${String(nr.receiptHash ?? "").slice(0, 16)}...]`,
    };
  }
  const violations = [...(decision.violations ?? []), { rule: nativeRes.rule || "R7", message: nativeRes.formattedMessage || nativeRes.error || "네이티브 검증에 실패했습니다." }];
  return {
    ...decision, passed: false, violations,
    nativeGate: { backend: "genius-harness", passed: false, exitCode: nativeRes.exitCode ?? 1, failureKind: nativeRes.failureKind ?? "verify_command_failed" },
    receiptText: `[완료 검증 반려] 위반 ${violations.length}건:\n${violations.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}`,
  };
}
