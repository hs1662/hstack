// 계층 2 거버넌스: 위험도 분류기, 안전장치 약화 탐지기, 완료 검증 게이트(R1~R11), 영수증 생성
import {
  buildPollutionWarningLine, DEFAULT_CONFIG, DEFAULT_SENSITIVE_PATTERNS,
  isExemptDocOrAssetPath, isSafeCustomRegex, MARKERS, RISK_REASON_LABELS,
} from "./constants.mjs";
import { normalizeRelPath } from "../core/io.mjs";
const DESTRUCTIVE_PATTERNS = [
  { id: "try_catch_removed", label: "예외 처리(try/catch) 제거", test: (t, r) => /\btry\s*\{/.test(t) && !/\btry\s*\{/.test(r) },
  { id: "auth_check_removed", label: "인증·권한 검사 제거", test: (t, r) => /\b(authorize|authenticate|requireAuth|isAdmin|checkPermission|verifyToken)\b/.test(t) && !/\b(authorize|authenticate|requireAuth|isAdmin|checkPermission|verifyToken)\b/.test(r) },
  { id: "test_skip_added", label: "테스트 건너뛰기(skip/only) 추가", test: (t, r) => !/\.(?:skip|only)\s*\(/.test(t) && /\.(?:skip|only)\s*\(/.test(r) },
  { id: "lint_disable_added", label: "린트·타입 검사 비활성화 추가", test: (t, r) => !/(?:@ts-ignore|@ts-nocheck|eslint-disable)/.test(t) && /(?:@ts-ignore|@ts-nocheck|eslint-disable)/.test(r) },
];
export function compileSensitivePatterns(rawPatterns = []) {
  const list = [...DEFAULT_SENSITIVE_PATTERNS];
  if (Array.isArray(rawPatterns)) {
    for (const src of rawPatterns) {
      if (!isSafeCustomRegex(src)) continue;
      try { list.push(new RegExp(src, "i")); } catch {}
    }
  }
  return list;
}
export function isSensitivePath(filePath, customPatterns = []) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const norm = filePath.replace(/\\/g, "/");
  if (isExemptDocOrAssetPath(norm)) return false;
  return compileSensitivePatterns(customPatterns).some((re) => {
    try { return re.test(norm); } catch { return false; }
  });
}
export function detectDestructiveEdit({ target = "", replacement = "", filePath = "" } = {}) {
  const t = String(target ?? ""), r = String(replacement ?? "");
  const signals = [];
  for (const p of DESTRUCTIVE_PATTERNS) {
    try { if (p.test(t, r)) signals.push(p.id); } catch {}
  }
  const tLines = t ? t.split("\n").length : 0;
  const rLines = r ? r.split("\n").length : 0;
  if (isSensitivePath(filePath) && tLines >= 60 && rLines < tLines * 0.4) {
    signals.push("sensitive_mass_delete");
  }
  return { detected: signals.length > 0, signals };
}
export function classifyRisk({ modifiedFiles = [], diffStatLines = 0, customSensitivePatterns = [], destructiveSignals = [] } = {}) {
  const nonExempt = modifiedFiles.filter((f) => !isExemptDocOrAssetPath(f));
  const sensitiveHits = nonExempt.filter((f) => isSensitivePath(f, customSensitivePatterns));
  const reasons = [];
  if (sensitiveHits.length > 0) reasons.push("sensitive_path");
  if (destructiveSignals.length > 0) reasons.push("destructive_edit");
  if (diffStatLines >= 250) reasons.push("large_diff");
  if (nonExempt.length >= 6) reasons.push("multi_file");
  let tier = "TIER_2";
  if (sensitiveHits.length > 0 || destructiveSignals.length > 0) tier = "TIER_0";
  else if (diffStatLines >= 250 || nonExempt.length >= 6) tier = "TIER_1";
  else if (nonExempt.length === 0) tier = "TIER_EXEMPT";
  return {
    tier, reasons,
    reasonLabels: reasons.map((r) => RISK_REASON_LABELS[r] ?? r),
    sensitiveHits, nonExemptFiles: nonExempt,
  };
}
// 완료 검증 게이트 핵심 판정기 (R1~R11, 계층 에스컬레이션, P2-7 실제 체크포인트 존재 여부 반영)
export function decideVerificationGate({
  claim = {}, ledger = null, gitLedger = null, sessionState = null,
  config = DEFAULT_CONFIG, hasAutoCheckpoint = false, testInfra = null,
} = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config ?? {}) };
  const root = gitLedger?.gitRoot || ledger?.cwd || process.cwd();
  const normList = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((f) => normalizeRelPath(f, root)).filter(Boolean))];
  const claimedModified = normList(claim.modified_files);
  const claimedInspected = normList(claim.inspected_files);
  const claimedRuns = Array.isArray(claim.verification_runs) ? claim.verification_runs : [];
  const selfAssessment = String(claim.self_assessment ?? "").trim();
  const actualModified = normList([...(ledger?.modifiedFiles ?? []), ...(gitLedger?.allDirtyFiles ?? [])]);
  const actualInspected = normList(ledger?.inspectedFiles ?? []);
  const actualVerify = ledger?.verificationCommands ?? [];
  const violations = [];
  const add = (rule, message) => violations.push({ rule, message });
  // R1: 자기 평가 요약 필수
  if (selfAssessment.length < 5) add("R1", "self_assessment에 확인한 근거와 완료 상태를 구체적으로 작성해야 합니다.");
  // R2: 실제 수정된 파일이 보고에서 누락되었는지 대조
  const ledgerModified = normList(ledger?.modifiedFiles ?? []);
  const unreported = ledgerModified.filter((f) => !claimedModified.includes(f));
  if (unreported.length > 0) {
    add("R2", `실제 수정된 파일이 modified_files에서 누락되었습니다: ${unreported.slice(0, 8).join(", ")}`);
  }
  // R3: 수정하지 않은 파일을 허위로 보고했는지 대조 (트랜스크립트/Git 가용 시)
  if (ledger?.available || gitLedger?.available) {
    const fabricated = claimedModified.filter((f) => !actualModified.includes(f));
    if (fabricated.length > 0) {
      add("R3", `실제 변경 기록에 없는 파일이 modified_files에 포함되었습니다: ${fabricated.slice(0, 8).join(", ")}`);
    }
  }
  // R4: 비면제 코드 수정이 있는데 읽은 파일 근거가 전혀 없거나 허위인지 대조 (격리 작업자 완료 턴은 작업자가 열람)
  const nonExemptModified = [...new Set([...ledgerModified, ...claimedModified])].filter((f) => !isExemptDocOrAssetPath(f));
  if (nonExemptModified.length > 0 && claimedInspected.length === 0 && !ledger?.turnWorkerCompleted) {
    add("R4", "코드 수정 근거로 직접 열람한 파일을 inspected_files에 기재해야 합니다.");
  }
  if (ledger?.available && claimedInspected.length > 0 && actualInspected.length > 0) {
    const uninspected = claimedInspected.filter((f) => !actualInspected.includes(f) && !actualModified.includes(f));
    if (uninspected.length > 0 && uninspected.length === claimedInspected.length) {
      add("R4", `inspected_files 중 실제 열람 기록과 일치하는 파일이 없습니다: ${uninspected.slice(0, 5).join(", ")}`);
    }
  }
  // R5: 비면제 코드 수정 후 검증 명령 실행 및 통과 여부 확인
  const hasPassClaim = claimedRuns.some((r) => r?.outcome === "pass" && String(r.command ?? "").trim());
  const hasValidNa = claimedRuns.some((r) => r?.outcome === "not_applicable" && String(r.reason_if_na ?? "").trim().length >= 5);
  if (nonExemptModified.length > 0) {
    if (!hasPassClaim && !hasValidNa) {
      add("R5", "코드 수정 후 실행한 검증 명령(outcome: 'pass') 또는 구체적 해당 없음 사유가 필요합니다.");
    }
    if (ledger?.available && hasPassClaim && actualVerify.length === 0 && (ledger.failedCommands?.length ?? 0) === 0) {
      add("R5", "보고된 검증 명령의 실제 실행 기록이 현재 턴 트랜스크립트에서 확인되지 않았습니다.");
    }
  }
  // R6: 마지막 쓰기 이후에 검증을 다시 실행했는지 시간순 검증
  if (ledger?.available && nonExemptModified.length > 0 && ledger.lastWriteStepIndex >= 0) {
    if (hasPassClaim && ledger.lastVerifyStepIndex >= 0 && ledger.lastVerifyStepIndex < ledger.lastWriteStepIndex) {
      add("R6", "마지막 파일 수정 이후 검증 명령을 재실행하지 않았습니다. 최종 수정 뒤 검증을 다시 실행하세요.");
    }
  }
  // R7: 검증 실패(fail)를 보고하면서 통과를 요청한 경우 차단
  if (claimedRuns.some((r) => r?.outcome === "fail")) {
    add("R7", "실패(fail) 상태인 검증 항목이 남아 있습니다. 실패를 수정하고 재검증한 뒤 다시 보고하세요.");
  }
  // R8: 테스트 인프라가 감지되는데 근거 없이 not_applicable만 낸 경우 경고/차단
  if (nonExemptModified.length > 0 && !hasPassClaim && hasValidNa && testInfra?.detected) {
    add("R8", `프로젝트에 테스트 인프라(${testInfra.runners.join(", ")})가 감지되었습니다. not_applicable 대신 실제 검증을 실행하세요.`);
  }
  // R9: 고위험(TIER_0/1) 변경 시 독립 감사관(hstack-auditor) 통과 판정 필수
  const risk = classifyRisk({
    modifiedFiles: nonExemptModified,
    diffStatLines: gitLedger?.diffStatLines ?? 0,
    customSensitivePatterns: cfg.sensitivePaths,
  });
  const requireAudit = cfg.auditMode === "always"
    || (cfg.auditMode !== "off" && (risk.tier === "TIER_0" || risk.tier === "TIER_1"));
  if (requireAudit && nonExemptModified.length > 0) {
    if (ledger?.available && ledger.auditVerdict !== "pass") {
      add("R9", `고위험(${risk.tier}: ${risk.reasonLabels.join(", ")}) 변경은 독립 감사관(hstack-auditor)의 '${MARKERS.AUDIT_VERDICT_PASS}' 판정이 필요합니다.`);
    }
  }
  const passed = violations.length === 0;
  const pollutionAlert = Boolean(sessionState?.pollutionAlert);
  const warnings = [];
  if (pollutionAlert) {
    // P2-7: 실제 자동 체크포인트가 디스크에 저장되었는지 여부(hasAutoCheckpoint)에 따라 정확한 문구 선택
    warnings.push(buildPollutionWarningLine(hasAutoCheckpoint));
  }
  const summary = passed
    ? `[완료 검증 통과] 위험 등급 ${risk.tier}, 수정 ${claimedModified.length}건, 검증 ${claimedRuns.length}건 확인 완료.`
    : `[완료 검증 반려] 위반 ${violations.length}건:\n${violations.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}`;
  return {
    passed, tier: risk.tier, risk, violations, warnings,
    hasAutoCheckpoint: Boolean(hasAutoCheckpoint),
    receiptText: warnings.length ? `${summary}\n${warnings.join("\n")}` : summary,
  };
}
