// ulw-dag 계층 2: 차세대 통합 작업 지휘 엔진(실시간 출발선, 기준선 대조, genius 실물 검문, 타사 교차 검수, 새 출발 복구, 부분 재실행, 2단계 무손실 요약)
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanGitEnv, computeWorkspaceKey, defaultDataDir, ensureDir, hasUnsafePathSymlink,
  openNoFollowRead, readJsonSafe, resolveGitRootFast, runSubprocessAsync, safeParseJson, sha256,
  writeFileAtomic, writeJsonAtomic,
} from "../core/io.mjs";
import {
  probeNativeQuotaAsync, resolveNativeHarnessBinary, runNativeVerifyAsync,
} from "../governance/native-harness.mjs";
import {
  ALLOWED_MODEL_IDS, assignModelForNode, assertImmutableMidNodeTransition, buildWorkerDirectivePrompt,
  decideExecutionTopology, escalateAssignment, FIVE_MODELS, readPstackSheets, selectCrossFamilyReviewers,
} from "./router.mjs";
import {
  deleteGraphTemplate, listGraphTemplates, loadGraphTemplate, saveGraphTemplate,
} from "./library.mjs";
import { detectAvailableRunners, runExternalWorker } from "./runners.mjs";
import {
  archiveWorktreeArtifacts, assertSafeId, cleanupSiblingWorktree, DEFAULT_PROTECTED_TEST_GLOBS,
  inspectAndScrubWorktreeScope, provisionSiblingWorktree, runGitIsolated, safeNodeDirSlug,
  sealWorktreeToCommit, SingleMergeQueue, validateExclusiveWriteScopes,
} from "./worktree.mjs";

export const DEFAULT_RUNNER_CONCURRENCY = Object.freeze({
  codex: 2,
  claude: 2,
  pi: 4,
  agy: 3,
});

const MAX_ROOT_CAUSE_CHARS = 500;
const RE_LINE_COL = /:\d+(?::\d+)?/g;
const RE_HEX_TOKEN = /\b[0-9a-f]{7,40}\b/g;
const RE_TMP_PATH = /\/tmp\/[^\s:"]+/g;
const RE_BUILTIN_TEST_FILE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const RE_BUILTIN_REWARD_HACK = /\b(?:test|it|describe|t)\s*\.\s*(?:skip|only|todo)\s*\(|\{\s*skip\s*:\s*true\b/;

async function restoreWorktreeToBase(worktreePath, baseSha, env = process.env) {
  await runGitIsolated(worktreePath, ["reset", "--hard", baseSha], { env });
  await runGitIsolated(worktreePath, ["clean", "-fd"], { env });
}

async function runBuiltinFallbackVerifyAsync({
  worktreePath,
  verifyCmd,
  baseSha,
  baselineSignatures = [],
  env = process.env,
  signal,
} = {}) {
  // 1. 검증 전 보상 해킹 Diff 스캔 (추가 줄 및 신규 테스트 파일에서 skip/only/todo 주입 탐지)
  const diffRes = await runGitIsolated(worktreePath, ["diff", baseSha], { env });
  const addedLines = String(diffRes.stdout || "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"));
  let hackDetected = addedLines.some((line) => RE_BUILTIN_REWARD_HACK.test(line.slice(1)));

  if (!hackDetected) {
    const untrackedRes = await runGitIsolated(worktreePath, ["ls-files", "--others", "--exclude-standard"], { env });
    const untrackedFiles = String(untrackedRes.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const rel of untrackedFiles) {
      if (!RE_BUILTIN_TEST_FILE.test(rel)) continue;
      const content = openNoFollowRead(join(worktreePath, rel), 256 * 1024);
      if (content !== null && RE_BUILTIN_REWARD_HACK.test(content)) {
        hackDetected = true;
        break;
      }
    }
  }

  if (hackDetected) {
    await restoreWorktreeToBase(worktreePath, baseSha, env);
    return {
      passed: false,
      failureKind: "reward_hacking_detected",
      error: "테스트 건너뛰기/단독 실행 눈속임 주입 적발",
    };
  }

  // 2. 검증 전 작업방 트리 스냅샷 기록
  const preStatus = (await runGitIsolated(worktreePath, ["status", "--porcelain"], { env })).stdout;
  const preDiff = String(diffRes.stdout || "");
  const preSnap = sha256(`${preStatus}\n---\n${preDiff}`);

  // 3. 검증 명령 실행
  const childEnv = cleanGitEnv(env);
  delete childEnv.NODE_TEST_CONTEXT;
  const cmdRes = await runSubprocessAsync("sh", ["-c", verifyCmd], {
    cwd: worktreePath,
    env: childEnv,
    timeout: 120_000,
    signal,
  });

  // 4. 검증 후 트리 불변(Exit 86 동등) 확인
  const postStatus = (await runGitIsolated(worktreePath, ["status", "--porcelain"], { env })).stdout;
  const postDiff = (await runGitIsolated(worktreePath, ["diff", baseSha], { env })).stdout;
  const postSnap = sha256(`${postStatus}\n---\n${postDiff}`);
  if (preSnap !== postSnap || cmdRes.status === 86) {
    await restoreWorktreeToBase(worktreePath, baseSha, env);
    return {
      passed: false,
      failureKind: "tree_mutated_exit_86",
      error: "검증 실행 중 작업방 파일 오염 감지(Exit 86)",
    };
  }

  // 5. 명령 실패 및 기준선 면제 판정
  if (cmdRes.error || cmdRes.signal || cmdRes.status !== 0) {
    const errText = (cmdRes.stderr || cmdRes.stdout || `exit=${cmdRes.status}`).slice(0, 600);
    const sigHash = normalizeErrorSignature(errText, "baseline_failure").hash;
    if (Array.isArray(baselineSignatures) && baselineSignatures.includes(sigHash)) {
      return { passed: true };
    }
    return {
      passed: false,
      failureKind: "verify_command_failed",
      error: errText,
    };
  }
  return { passed: true };
}

function canonicalJson(val) {
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  if (val && typeof val === "object") {
    const keys = Object.keys(val).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(",")}}`;
  }
  return JSON.stringify(val);
}

export function computeNodeMerkleKey(node, upstreamDigests = {}) {
  // loadSkills는 의도적으로 지문에서 제외(스킬 편집만으로 기완료 노드 무효화 방지)
  return sha256(canonicalJson({
    id: node.id,
    role: node.role || "build",
    category: node.category || "unspecified-high",
    prompt: String(node.prompt ?? ""),
    writeScope: [...(node.writeScope ?? [])].sort(),
    readScope: [...(node.readScope ?? [])].sort(),
    verifyCmd: String(node.verifyCmd ?? ""),
    allowTestMutation: Boolean(node.allowTestMutation),
    upstreamDigests,
  }));
}

export function normalizeErrorSignature(errorText, errorClass = "verify_failure") {
  const norm = String(errorText ?? "")
    .replace(RE_TMP_PATH, "<TMP>")
    .replace(RE_LINE_COL, ":<LOC>")
    .replace(RE_HEX_TOKEN, "<HASH>")
    .replace(/\s+/g, " ")
    .trim();
  const digest = sha256(`${errorClass}::${norm}`).slice(0, 16);
  return { errorClass, normalizedText: norm.slice(0, 240), hash: digest };
}

function truncateChars(str, maxChars = MAX_ROOT_CAUSE_CHARS) {
  const s = String(str ?? "").trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 3))}...`;
}

export function decideRepairStrategy({
  failureKind = "verify_command_failed",
  errorText = "",
  currentTree = "",
  treeHistory = [],
  sigCounts = {},
  repairRound = 0,
  maxRepairRounds = 3,
  originalGoal = "",
} = {}) {
  const sig = normalizeErrorSignature(errorText, failureKind);
  const nextCount = (sigCounts[sig.hash] ?? 0) + 1;
  const rootCause = truncateChars(errorText || failureKind, MAX_ROOT_CAUSE_CHARS);

  if (repairRound >= maxRepairRounds) {
    return {
      action: "escalate",
      reason: `max_repair_rounds_exhausted(${maxRepairRounds})`,
      signature: sig,
      nextSigCount: nextCount,
      rootCause,
      forbiddenScenario: "",
      prompt: "",
    };
  }

  const nextHist = currentTree ? [...treeHistory, currentTree] : [...treeHistory];
  const n = nextHist.length;
  const isOscillation = n >= 3 && nextHist[n - 1] === nextHist[n - 3] && nextHist[n - 1] !== nextHist[n - 2];

  let cleanSlateReason = null;
  let forbiddenScenario = "";
  if (failureKind === "reward_hacking_detected" || failureKind === "revert_proof_failed") {
    cleanSlateReason = "reward_hacking_or_tautological_test";
    forbiddenScenario = "테스트 건너뛰기(.skip/.only), 단언문 삭제·약화, 보호 점검 파일 수정, 가짜 통과 테스트 작성 금지.";
  } else if (failureKind === "tree_mutated_exit_86") {
    cleanSlateReason = "tree_mutated_during_verify_exit_86";
    forbiddenScenario = "검증 명령 실행 도중 추적 파일이나 작업 폴더를 변경하는 부작용 코드를 남기지 말 것.";
  } else if (failureKind === "scope_violation") {
    cleanSlateReason = "write_scope_violation";
    forbiddenScenario = "할당된 writeScope 바깥의 파일이나 보호 경로를 절대 수정하지 말 것.";
  } else if (isOscillation) {
    cleanSlateReason = "aba_tree_oscillation";
    forbiddenScenario = "이전 실패 상태로 되돌아가는 앞뒤 진동(A->B->A) 편집 경로를 폐기하고 근본 원인부터 다시 설계할 것.";
  } else if (nextCount >= 2) {
    cleanSlateReason = "identical_error_repeated_twice";
    forbiddenScenario = `동일 오류(${sig.errorClass}:${sig.hash})를 두 번 재현한 이전 접근법을 전면 폐기하고 다른 해법으로 처음부터 구현할 것.`;
  }

  if (cleanSlateReason) {
    const prompt = [
      `[새 출발 복구(Clean-Slate Discard) 라운드 ${repairRound + 1}/${maxRepairRounds} — 사유: ${cleanSlateReason}]`,
      "[원래 목표]",
      String(originalGoal || "").trim(),
      "",
      "[핵심 실패 원인 (500자 이내)]",
      rootCause,
      "",
      "[금지 경로]",
      forbiddenScenario,
    ].join("\n");
    return {
      action: "clean_slate",
      reason: cleanSlateReason,
      signature: sig,
      nextSigCount: nextCount,
      rootCause,
      forbiddenScenario,
      prompt,
    };
  }

  const prompt = [
    `[제자리 수리 라운드 ${repairRound + 1}/${maxRepairRounds}]`,
    `오류 분류: ${sig.errorClass} (${sig.hash})`,
    `요약: ${rootCause}`,
    "테스트를 건너뛰거나 단언문을 약화하지 말고 근본 원인을 수정한 뒤 검증을 통과하라.",
  ].join("\n");
  return {
    action: "in_place",
    reason: "first_local_failure",
    signature: sig,
    nextSigCount: nextCount,
    rootCause,
    forbiddenScenario: "",
    prompt,
  };
}

// --- 착수 전 기존 실패 기준선 기록 ---
export async function captureBaselineFailures({ repoRoot, baselineVerifyCmd = "", env = process.env } = {}) {
  const cmd = String(baselineVerifyCmd ?? "").trim();
  if (!cmd) return { captured: false, passed: true, signatures: [], exitCode: 0, outputSnippet: "" };
  const childEnv = cleanGitEnv(env);
  delete childEnv.NODE_TEST_CONTEXT;
  const res = await runSubprocessAsync("sh", ["-c", cmd], { cwd: resolve(repoRoot), env: childEnv, timeout: 120_000 });
  const ok = !res.error && !res.signal && res.status === 0;
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
  if (ok) return { captured: true, passed: true, signatures: [], exitCode: 0, outputSnippet: combined.slice(0, 400) };
  // 실패 라인별 시그니처 추출
  const failLines = combined.split(/\r?\n/).filter((l) => /(?:FAIL|not ok|AssertionError|Error:|✗|✖)/i.test(l));
  const sigs = (failLines.length ? failLines : [combined.slice(0, 240)]).map((l) => normalizeErrorSignature(l, "baseline_failure").hash);
  return {
    captured: true,
    passed: false,
    signatures: [...new Set(sigs)],
    exitCode: res.status ?? 1,
    outputSnippet: combined.slice(0, 600),
  };
}

// --- 인용 스팬 실재 검증 + 2단계 무손실 대량 요약 (48개 제한 없음) ---
export function verifyCitationSpans(repoRoot, citations = []) {
  const root = resolve(repoRoot);
  const verified = [];
  const forged = [];
  const lineCache = new Map();

  for (const cite of Array.isArray(citations) ? citations : []) {
    const rawPath = String(cite?.path ?? "").trim().replace(/\\/g, "/");
    const startLine = Number(cite?.startLine ?? 1);
    const endLine = Number(cite?.endLine ?? startLine);
    if (!rawPath || isAbsolute(rawPath) || rawPath.startsWith("..") || /(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) {
      forged.push({ ...cite, reason: "invalid_relative_path" });
      continue;
    }
    const abs = join(root, rawPath);
    if (hasUnsafePathSymlink(abs) || !existsSync(abs)) {
      forged.push({ ...cite, reason: "file_not_found" });
      continue;
    }
    let lines = lineCache.get(abs);
    if (!lines) {
      const content = openNoFollowRead(abs, 4 * 1024 * 1024);
      if (content === null) {
        forged.push({ ...cite, reason: "unreadable_or_symlink" });
        continue;
      }
      lines = content.length === 0 ? [] : content.replace(/\r?\n$/, "").split(/\r?\n/);
      lineCache.set(abs, lines);
    }
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > lines.length) {
      forged.push({ ...cite, actualLines: lines.length, reason: "line_range_out_of_bounds" });
      continue;
    }
    const snippet = lines.slice(startLine - 1, endLine).join("\n");
    verified.push({ ...cite, actualLines: lines.length, sha256: sha256(snippet).slice(0, 16) });
  }
  return { ok: forged.length === 0, verified, forged };
}

export async function runTwoStageLosslessSynthesis({
  repoRoot,
  shards = [],
  clusterSize = 12,
  env = process.env,
  customExecutor = null,
} = {}) {
  const list = Array.isArray(shards) ? shards : [];
  if (!list.length) return { ok: false, code: "ERR_SYNTHESIS_EMPTY", error: "취합할 조사 샤드가 없습니다." };
  const cap = Math.max(2, Number(clusterSize) || 12);

  // 1. 전 샤드 인용 스팬 실재 검증 및 기대 명단 봉인 (48개 제한 없음)
  const expectedRoster = [];
  const allClaims = [];
  const allFailures = [];
  const forgedCitations = [];

  for (const shard of list) {
    const sid = String(shard?.shardId ?? shard?.id ?? "");
    if (!sid) return { ok: false, code: "ERR_SYNTHESIS_SCHEMA", error: "모든 샤드에 shardId가 필요합니다." };
    expectedRoster.push(sid);
    const claimCitations = (shard.claims ?? []).flatMap((c) => (Array.isArray(c?.citations) ? c.citations : []));
    const citeCheck = verifyCitationSpans(repoRoot, [...(shard.citations ?? []), ...claimCitations]);
    if (!citeCheck.ok) forgedCitations.push(...citeCheck.forged.map((f) => ({ shardId: sid, ...f })));
    for (const c of shard.claims ?? []) {
      allClaims.push({
        shardId: sid,
        claimId: String(c.claimId || `${sid}:${allClaims.length + 1}`),
        text: String(c.text ?? ""),
        disposition: c.disposition || "retained",
        citations: c.citations ?? [],
      });
    }
    for (const f of shard.failures ?? []) {
      allFailures.push({ shardId: sid, ...f });
    }
  }

  if (forgedCitations.length > 0) {
    return {
      ok: false,
      code: "ERR_FORGED_CITATION",
      error: `실재하지 않는 파일 또는 줄 번호 인용 ${forgedCitations.length}건을 차단했습니다.`,
      forgedCitations,
    };
  }

  // 2. 1단계 중간 묶음 요약 (Gemini 4 Neon @high 병렬 실행)
  const neonRoute = assignModelForNode({ category: "review-wide", role: "synthesize", estimatedContextTokens: 300_000 });
  const clusters = [];
  for (let i = 0; i < list.length; i += cap) clusters.push(list.slice(i, i + cap));

  const clusterSummaries = await Promise.all(clusters.map(async (group, idx) => {
    const clusterId = `cluster-${idx + 1}`;
    const memberIds = group.map((s) => String(s.shardId ?? s.id));
    const memberClaims = allClaims.filter((c) => memberIds.includes(c.shardId));
    const memberFailures = allFailures.filter((f) => memberIds.includes(f.shardId));
    let summaryText = `묶음 ${idx + 1}(${memberIds.length}개 샤드): 핵심 주장 ${memberClaims.length}건, 보존 실패/예외 ${memberFailures.length}건.`;
    if (typeof customExecutor === "function") {
      const r = await runExternalWorker({
        runner: neonRoute.runner,
        model: "gemini-4-neon",
        effort: "high",
        prompt: `중간 묶음 요약(${clusterId}): 샤드 ${memberIds.join(", ")}의 주장 ${memberClaims.length}건과 실패 ${memberFailures.length}건을 누락 없이 압축하라.`,
        cwd: repoRoot,
        readOnly: true,
        env,
        customExecutor,
      });
      if (r.ok && r.output) summaryText = r.output;
    }
    return {
      clusterId,
      model: "gemini-4-neon",
      effort: "high",
      memberShardIds: memberIds,
      claims: memberClaims,
      failures: memberFailures,
      summary: summaryText,
    };
  }));

  // 3. 2단계 최종 종합 (Gemini 4 Carbon @high) + 무손실 명단 대조
  const carbonRoute = assignModelForNode({ category: "synthesize", role: "synthesize", estimatedContextTokens: 400_000 });
  const coveredShards = new Set(clusterSummaries.flatMap((c) => c.memberShardIds));
  const missingShardIds = expectedRoster.filter((id) => !coveredShards.has(id));

  // 중복 주장 연결 및 충돌 보존 (절대 삭제 금지)
  const seenByText = new Map();
  const dispositions = [];
  for (const cl of allClaims) {
    const key = cl.text.trim().toLowerCase();
    if (seenByText.has(key)) {
      dispositions.push({ ...cl, disposition: "duplicateOf", duplicateOf: seenByText.get(key) });
    } else {
      seenByText.set(key, cl.claimId);
      dispositions.push({ ...cl, disposition: cl.disposition || "retained" });
    }
  }

  let finalReport = `총 ${expectedRoster.length}개 샤드(${clusterSummaries.length}개 중간 묶음) 무손실 종합 완료. 주장 ${dispositions.length}건(유지 ${dispositions.filter((d) => d.disposition === "retained").length}건, 중복 연결 ${dispositions.filter((d) => d.disposition === "duplicateOf").length}건), 실패·예외 보존 ${allFailures.length}건.`;
  if (typeof customExecutor === "function") {
    const r = await runExternalWorker({
      runner: carbonRoute.runner,
      model: "gemini-4-carbon",
      effort: "high",
      prompt: `최종 종합: ${clusterSummaries.length}개 중간 묶음 요약을 근거 누락 없이 통합 보고서로 작성하라.`,
      cwd: repoRoot,
      readOnly: true,
      env,
      customExecutor,
    });
    if (r.ok && r.output) finalReport = r.output;
  }

  return {
    ok: missingShardIds.length === 0,
    status: missingShardIds.length === 0 ? "complete" : "partial",
    totalShards: expectedRoster.length,
    clusterCount: clusterSummaries.length,
    stage1Model: "gemini-4-neon",
    stage2Model: "gemini-4-carbon",
    missingShardIds,
    retainedClaims: dispositions,
    preservedFailures: allFailures,
    clusterSummaries,
    finalReport,
  };
}

// --- 생산자와 다른 회사 모델 교차 검수 + 최대 2라운드 근거 대조 자율 판정 ---
export async function runCrossFamilyReviewGate({
  repoRoot,
  runId,
  producerAssignments = [],
  diffSummary = "",
  changedFiles = [],
  availableRunners = null,
  quotaStatus = null,
  confidentialMode = false,
  env = process.env,
  reviewExecutor = null,
} = {}) {
  const reviewers = selectCrossFamilyReviewers(producerAssignments, { availableRunners, quotaStatus, confidentialMode });
  const runReviewer = async (kind, assignment, prompt, round) => {
    if (typeof reviewExecutor === "function") {
      return await reviewExecutor({ kind, assignment, prompt, round, changedFiles, diffSummary });
    }
    const r = await runExternalWorker({
      runner: assignment.runner,
      model: assignment.model,
      effort: assignment.effort,
      prompt,
      cwd: repoRoot,
      runId,
      nodeId: `review-${kind}-r${round}`,
      readOnly: true,
      env,
    });
    const text = r.output || r.rawStderr || "";
    const verdict = /\bISSUES\b|\[감사 판정:\s*반려\]/i.test(text) ? "ISSUES" : "PASS";
    return { verdict, findings: verdict === "ISSUES" ? [{ summary: text.slice(0, 400), evidenceVerified: false }] : [], raw: text };
  };

  const basePrompt = (lens) => [
    `[교차 검수 (${lens})] 변경 파일: ${changedFiles.join(", ") || "(없음)"}`,
    diffSummary ? `변경 요약:\n${diffSummary.slice(0, 4000)}` : "",
    "실제 파일과 줄 번호 근거로 입증 가능한 결함만 ISSUES로 보고하고, 없으면 PASS로 답하라.",
  ].filter(Boolean).join("\n");

  const [deepR1, wideR1] = await Promise.all([
    runReviewer("deep", reviewers.deep, basePrompt("깊은 논리·계약 검수"), 1),
    runReviewer("wide", reviewers.wide, basePrompt("넓은 영향·회귀 검수"), 1),
  ]);

  const rounds = [{ round: 1, deep: deepR1, wide: wideR1 }];
  let finalVerdict = "PASS";
  let adoptedFindings = [];

  if (deepR1.verdict === "PASS" && wideR1.verdict === "PASS") {
    return { ok: true, verdict: "PASS", reviewers, rounds, adoptedFindings: [] };
  }
  if (deepR1.verdict === "ISSUES" && wideR1.verdict === "ISSUES") {
    adoptedFindings = [...(deepR1.findings ?? []), ...(wideR1.findings ?? [])];
    return { ok: false, verdict: "ISSUES", reviewers, rounds, adoptedFindings };
  }

  // 의견 충돌(PASS vs ISSUES) -> 최대 2라운드 근거 대조 자율 판정
  let curDeep = deepR1;
  let curWide = wideR1;
  for (let debateRound = 1; debateRound <= 2; debateRound++) {
    const challenger = curDeep.verdict === "ISSUES" ? curDeep : curWide;
    const challengerKind = curDeep.verdict === "ISSUES" ? "deep" : "wide";
    // 제시된 인용 스팬이 실제 파일에 존재하는지 기계 검증
    const citations = (challenger.findings ?? []).flatMap((f) => f.citations ?? []);
    const citeAudit = citations.length ? verifyCitationSpans(repoRoot, citations) : { ok: true, verified: [], forged: [] };
    const debatePrompt = [
      `[근거 대조 토론 ${debateRound}/2라운드]`,
      `상대 검수자(${challengerKind}) 지적 사항: ${JSON.stringify(challenger.findings ?? [])}`,
      `기계 스팬 검증 결과: 유효=${citeAudit.verified.length}건, 허위=${citeAudit.forged.length}건`,
      "실제 코드와 실행 근거로 지적의 진위를 판정하고 최종 PASS 또는 ISSUES를 반환하라.",
    ].join("\n");
    const [dNext, wNext] = await Promise.all([
      runReviewer("deep", reviewers.deep, debatePrompt, debateRound + 1),
      runReviewer("wide", reviewers.wide, debatePrompt, debateRound + 1),
    ]);
    rounds.push({ round: debateRound + 1, debateRound, deep: dNext, wide: wNext, citeAudit });
    curDeep = dNext;
    curWide = wNext;
    if (curDeep.verdict === curWide.verdict) {
      finalVerdict = curDeep.verdict;
      if (finalVerdict === "ISSUES") adoptedFindings = [...(curDeep.findings ?? []), ...(curWide.findings ?? [])];
      return { ok: finalVerdict === "PASS", verdict: finalVerdict, reviewers, rounds, adoptedFindings, resolvedByDebate: true };
    }
  }

  // 2라운드 대조 후에도 불일치하면 실제 스팬·재현 증거가 확인된 지적만 채택(근거 없는 추측은 기각)
  const allDisputed = [...(curDeep.findings ?? []), ...(curWide.findings ?? [])];
  const verifiedFindings = allDisputed.filter((f) => {
    if (f?.reproduced === true) return true;
    const c = f?.citations ?? [];
    return c.length > 0 && verifyCitationSpans(repoRoot, c).ok;
  });
  finalVerdict = verifiedFindings.length > 0 ? "ISSUES" : "PASS";
  return {
    ok: finalVerdict === "PASS",
    verdict: finalVerdict,
    reviewers,
    rounds,
    adoptedFindings: verifiedFindings,
    resolvedByDebate: true,
  };
}

// --- 런 영속 저장소 헬퍼 ---
function runStorePaths(repoRoot, runId, dataDir = defaultDataDir()) {
  const safeRun = assertSafeId(runId, "runId");
  const wsKey = computeWorkspaceKey(resolve(repoRoot));
  const dir = join(resolve(dataDir), "ulw", wsKey, "runs", safeRun);
  return {
    wsKey,
    dir,
    statePath: join(dir, "state.json"),
    walPath: join(dir, "events.jsonl"),
    handoffsDir: join(dir, "handoffs"),
  };
}

function appendWalEvent(walPath, seq, type, payload) {
  ensureDir(resolve(walPath, ".."), 0o700);
  appendFileSync(walPath, `${JSON.stringify({ seq, ts: new Date().toISOString(), type, payload })}\n`, { encoding: "utf8", mode: 0o600 });
}

export function loadUlwRunState({ repoRoot = process.cwd(), runId, dataDir = defaultDataDir() } = {}) {
  const root = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const paths = runStorePaths(root, runId, dataDir);
  return readJsonSafe(paths.statePath, null);
}

// --- 실행 통로별 동시성 세마포어 ---
class ConcurrencyPool {
  constructor(globalLimit = 6, runnerLimits = DEFAULT_RUNNER_CONCURRENCY) {
    this.globalLimit = Math.max(1, Number(globalLimit) || 6);
    this.runnerLimits = { ...DEFAULT_RUNNER_CONCURRENCY, ...(runnerLimits ?? {}) };
    this.globalActive = 0;
    this.runnerActive = Object.create(null);
  }
  canAcquire(runner) {
    const rLim = Math.max(1, Number(this.runnerLimits[runner] ?? 2));
    return this.globalActive < this.globalLimit && (this.runnerActive[runner] ?? 0) < rLim;
  }
  acquire(runner) {
    this.globalActive++;
    this.runnerActive[runner] = (this.runnerActive[runner] ?? 0) + 1;
  }
  release(runner) {
    this.globalActive = Math.max(0, this.globalActive - 1);
    this.runnerActive[runner] = Math.max(0, (this.runnerActive[runner] ?? 1) - 1);
  }
}

export function planUlwRun({
  goal = "",
  nodes = [],
  candidateFiles = [],
  estimatedMinutes = null,
  isLongProseOrDoc = false,
  isTightlyCoupledSingleProblem = false,
  importCouplingRatio = 0,
  fanoutJustification = null,
  protectedTests = DEFAULT_PROTECTED_TEST_GLOBS,
  confidentialMode = false,
  estimatedContextTokens = 0,
  env = process.env,
} = {}) {
  const availableRunners = detectAvailableRunners(env);
  const topo = decideExecutionTopology({
    goal,
    nodes,
    candidateFiles,
    estimatedMinutes,
    isLongProseOrDoc,
    isTightlyCoupledSingleProblem,
    importCouplingRatio,
    fanoutJustification,
    confidentialMode,
    estimatedContextTokens,
    availableRunners,
  });
  if (!topo.ok) return topo;

  const scopeCheck = validateExclusiveWriteScopes(topo.nodes, { protectedTests });
  if (!scopeCheck.ok) {
    return {
      ok: false,
      mode: "rejected",
      code: scopeCheck.overlaps.length ? "ERR_WRITE_SCOPE_OVERLAP" : "ERR_PROTECTED_TEST_SCOPE",
      error: scopeCheck.overlaps.length
        ? `동시 실행 가능 노드의 쓰기 범위가 겹칩니다(반례 경로: ${scopeCheck.overlaps[0].witnessPath}).`
        : `보호 점검 파일(${scopeCheck.protectedViolations[0].witnessPath})은 allowTestMutation 없이 수정할 수 없습니다.`,
      overlaps: scopeCheck.overlaps,
      protectedViolations: scopeCheck.protectedViolations,
    };
  }

  const assignments = {};
  for (const n of topo.nodes) {
    assignments[n.id] = assignModelForNode({
      category: n.category || "unspecified-high",
      role: n.role || "build",
      prompt: n.prompt || goal,
      estimatedContextTokens: n.estimatedContextTokens ?? estimatedContextTokens,
      confidentialMode: n.confidentialMode ?? confidentialMode,
      preferredRunner: n.runner ?? null,
      availableRunners,
    });
  }
  const producers = Object.values(assignments).filter((_, i) => (topo.nodes[i]?.writeScope?.length ?? 0) > 0);
  const crossReviewers = producers.length ? selectCrossFamilyReviewers(producers, { availableRunners, confidentialMode }) : null;

  return {
    ok: true,
    mode: topo.mode,
    reason: topo.reason,
    metrics: topo.metrics ?? null,
    directRoute: topo.route ?? null,
    nodes: topo.nodes,
    insertedReducers: topo.insertedReducers ?? [],
    assignments,
    crossReviewers,
    availableRunners,
  };
}

export async function runUlwGraph({
  repoRoot = process.cwd(),
  runId = `ulw-${Date.now().toString(36)}`,
  goal = "",
  nodes = [],
  candidateFiles = [],
  isLongProseOrDoc = false,
  isTightlyCoupledSingleProblem = false,
  importCouplingRatio = 0,
  fanoutJustification = null,
  baselineVerifyCmd = "",
  integrationVerifyCmd = "",
  protectedTests = DEFAULT_PROTECTED_TEST_GLOBS,
  globalConcurrency = 6,
  runnerConcurrency = DEFAULT_RUNNER_CONCURRENCY,
  maxRepairRounds = 3,
  enableCrossReview = true,
  landMode = "ff-only",
  autoLand = true,
  confidentialMode = false,
  estimatedContextTokens = 0,
  quotaGuard = true,
  dataDir = defaultDataDir(),
  env = process.env,
  customExecutor = null,
  reviewExecutor = null,
  existingState = null,
  preserveCompletedNodeIds = null,
  signal = null,
} = {}) {
  const absRepo = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  if (hasUnsafePathSymlink(absRepo)) {
    return { ok: false, code: "ERR_SYMLINK_FORBIDDEN", error: "심볼릭 링크 저장소 경로는 허용되지 않습니다." };
  }

  // 1. 사전 계획(양방향 판단 + 배타 구역 곱 오토마타 검증 + 모델 배정)
  const plan = planUlwRun({
    goal,
    nodes,
    candidateFiles,
    isLongProseOrDoc,
    isTightlyCoupledSingleProblem,
    importCouplingRatio,
    fanoutJustification,
    protectedTests,
    confidentialMode,
    estimatedContextTokens,
    env,
  });
  if (!plan.ok) return plan;

  // 2. 잔여 사용량 조회 연동(genius-harness quota --json)
  const quotaStatus = quotaGuard ? await probeNativeQuotaAsync({ env }) : { available: false, ok: true, exhausted: false, buckets: {} };
  const headRes = await runGitIsolated(absRepo, ["rev-parse", "HEAD"], { env });
  const baseSha = existingState?.baseSha || headRes.stdout.trim();
  if (!baseSha) {
    return { ok: false, code: "ERR_NO_GIT_HEAD", error: "Git 커밋 기준선(HEAD)을 확인할 수 없습니다." };
  }

  // 3. 착수 전 기존 실패 기준선 기록
  const baseline = existingState?.baseline ?? await captureBaselineFailures({ repoRoot: absRepo, baselineVerifyCmd, env });
  const paths = runStorePaths(absRepo, runId, dataDir);
  ensureDir(paths.dir, 0o700);
  ensureDir(paths.handoffsDir, 0o700);

  const preserveSet = new Set(preserveCompletedNodeIds ?? []);
  const graphNodes = plan.nodes;
  const byId = new Map(graphNodes.map((n) => [n.id, n]));
  const dependents = new Map(graphNodes.map((n) => [n.id, []]));
  const inDegree = new Map(graphNodes.map((n) => [n.id, 0]));
  for (const n of graphNodes) {
    for (const dep of n.dependsOn ?? []) {
      if (!byId.has(dep)) return { ok: false, code: "ERR_DANGLING_DEP", error: `존재하지 않는 선행 노드: ${dep}` };
      dependents.get(dep).push(n.id);
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
    }
  }

  // 임계 경로 깊이(Critical Path Weight) 계산으로 우선순위 정렬
  const cpWeight = new Map();
  const calcCp = (id) => {
    if (cpWeight.has(id)) return cpWeight.get(id);
    const children = dependents.get(id) ?? [];
    const w = 1 + (children.length ? Math.max(...children.map(calcCp)) : 0);
    cpWeight.set(id, w);
    return w;
  };
  for (const n of graphNodes) calcCp(n.id);

  let walSeq = existingState?.walSeq ?? 0;
  const emit = (type, payload) => { appendWalEvent(paths.walPath, ++walSeq, type, payload); };

  const nodeStates = {};
  for (const n of graphNodes) {
    const prev = existingState?.nodes?.[n.id];
    if (preserveSet.has(n.id) && prev && (prev.status === "merged" || prev.status === "accepted")) {
      nodeStates[n.id] = { ...prev, reusedFromCache: true };
    } else {
      const assignment = assignModelForNode({
        category: n.category || "unspecified-high",
        role: n.role || "build",
        prompt: n.prompt || goal,
        estimatedContextTokens: n.estimatedContextTokens ?? estimatedContextTokens,
        confidentialMode: n.confidentialMode ?? confidentialMode,
        preferredRunner: n.runner ?? null,
        availableRunners: plan.availableRunners,
        quotaStatus,
      });
      nodeStates[n.id] = {
        id: n.id,
        role: n.role || "build",
        category: n.category || "unspecified-high",
        writeScope: [...(n.writeScope ?? [])],
        status: "pending",
        assignment,
        attempts: 0,
        repairRound: 0,
        escalationStep: 0,
        sigCounts: {},
        treeHistory: [],
        changedFiles: [],
        outputDigest: null,
        sealedCommit: null,
        handoffPath: join(paths.handoffsDir, `${safeNodeDirSlug(n.id)}.md`),
        merkleKey: null,
        reusedFromCache: false,
        timeline: {},
      };
    }
  }

  const mergeQueue = new SingleMergeQueue({
    repoRoot: absRepo,
    runId,
    baseSha: existingState?.acceptedTip || baseSha,
    dataDir,
    integrationVerifyCmd,
    env,
  });
  await mergeQueue.initializeRef();

  const state = {
    schemaVersion: 1,
    runId,
    repoRoot: absRepo,
    goal,
    mode: plan.mode,
    baseSha,
    acceptedTip: mergeQueue.acceptedTip,
    baseline,
    quotaStatus,
    definitionNodes: graphNodes,
    nodes: nodeStates,
    eventsCount: 0,
    startedAt: existingState?.startedAt ?? new Date().toISOString(),
    finishedAt: null,
    status: "running",
    walSeq,
  };
  const persistState = () => { state.walSeq = walSeq; state.acceptedTip = mergeQueue.acceptedTip; writeJsonAtomic(paths.statePath, state, 0o600); };
  emit("RunStarted", { runId, mode: plan.mode, nodeCount: graphNodes.length, baseSha });
  persistState();

  // 기완료(보존) 노드의 후행 inDegree 즉시 차감
  for (const n of graphNodes) {
    const st = nodeStates[n.id];
    if (st.status === "merged" || st.status === "accepted") {
      for (const childId of dependents.get(n.id) ?? []) {
        inDegree.set(childId, Math.max(0, (inDegree.get(childId) ?? 1) - 1));
      }
    }
  }

  const readyQueue = [];
  const pushReady = (id) => {
    if (nodeStates[id].status !== "pending") return;
    nodeStates[id].status = "ready";
    readyQueue.push(id);
    readyQueue.sort((a, b) => (cpWeight.get(b) - cpWeight.get(a)) || a.localeCompare(b));
  };
  for (const n of graphNodes) {
    if (nodeStates[n.id].status === "pending" && (inDegree.get(n.id) ?? 0) === 0) pushReady(n.id);
  }

  const pool = new ConcurrencyPool(globalConcurrency, runnerConcurrency);
  const runningPromises = new Set();

  const markDescendantsSkipped = (failedId) => {
    const stack = [...(dependents.get(failedId) ?? [])];
    while (stack.length) {
      const cid = stack.pop();
      const cst = nodeStates[cid];
      if (!cst || cst.status === "skipped" || cst.status === "merged" || cst.status === "accepted") continue;
      cst.status = "skipped";
      cst.skipReason = `upstream_failed:${failedId}`;
      emit("NodeSkipped", { nodeId: cid, upstream: failedId });
      for (const nxt of dependents.get(cid) ?? []) stack.push(nxt);
    }
  };

  const executeSingleNode = async (nodeId) => {
    const node = byId.get(nodeId);
    const st = nodeStates[nodeId];
    const hasWrite = (node.writeScope?.length ?? 0) > 0;
    const upstreamDigests = {};
    const handoffReadPaths = [];
    for (const dep of node.dependsOn ?? []) {
      upstreamDigests[dep] = nodeStates[dep]?.outputDigest ?? "";
      if (nodeStates[dep]?.handoffPath && existsSync(nodeStates[dep].handoffPath)) {
        handoffReadPaths.push(nodeStates[dep].handoffPath);
      }
    }
    st.merkleKey = computeNodeMerkleKey(node, upstreamDigests);
    st.status = "running";
    st.timeline.startedAtMs = Date.now();
    emit("NodeStarted", { nodeId, model: st.assignment.model, effort: st.assignment.effort, runner: st.assignment.runner });
    persistState();

    let repairBrief = null;
    let currentWorktree = null;
    let nodeBaseSha = mergeQueue.acceptedTip;

    try {
      while (true) {
        st.attempts++;
        if (hasWrite && !currentWorktree) {
          nodeBaseSha = mergeQueue.acceptedTip;
          currentWorktree = await provisionSiblingWorktree({
            repoRoot: absRepo,
            runId,
            nodeId,
            baseSha: nodeBaseSha,
            attempt: st.attempts,
            dataDir,
            env,
          });
          st.worktreePath = currentWorktree.worktreePath;
        }
        const execDir = hasWrite ? currentWorktree.worktreePath : absRepo;
        const directive = buildWorkerDirectivePrompt({
          node,
          assignment: st.assignment,
          runGoal: goal,
          worktreeDir: execDir,
          handoffReadPaths,
          handoffWritePath: st.handoffPath,
          repairBrief,
          env,
        });

        const nodeTmpDir = currentWorktree?.tmpDir || join(paths.dir, "tmp", safeNodeDirSlug(nodeId));
        // 작업원 실행(보안 필터 오탐 시 Claude Mythos 5.2로 즉시 우회)
        let workerRes = await runExternalWorker({
          runner: st.assignment.runner,
          model: st.assignment.model,
          effort: st.assignment.effort,
          prompt: directive,
          cwd: execDir,
          runId,
          nodeId,
          tmpDir: nodeTmpDir,
          readOnly: !hasWrite,
          signal,
          env,
          customExecutor,
        });

        if (!workerRes.ok && workerRes.failureKind === "safety_filter_false_positive" && st.assignment.model === "gpt-6.3-astra") {
          const bypass = assignModelForNode({
            category: node.category || "ultrabrain",
            role: node.role || "build",
            prompt: node.prompt,
            securityFilterBypass: true,
            availableRunners: plan.availableRunners,
            quotaStatus,
          });
          st.assignment = bypass;
          emit("ModelFallback", { nodeId, reason: "safety_filter_false_positive", nextModel: bypass.model, nextEffort: bypass.effort });
          const bypassDirective = buildWorkerDirectivePrompt({
            node, assignment: bypass, runGoal: goal, worktreeDir: execDir, handoffReadPaths, handoffWritePath: st.handoffPath, repairBrief, env,
          });
          workerRes = await runExternalWorker({
            runner: bypass.runner,
            model: bypass.model,
            effort: bypass.effort,
            prompt: bypassDirective,
            cwd: execDir,
            runId,
            nodeId,
            tmpDir: nodeTmpDir,
            readOnly: !hasWrite,
            signal,
            env,
            customExecutor,
          });
        }

        // 일시적 공급자 오류(429/503/실행기 미설치) -> 예비 체인 다음 후보로 노드 경계 전환
        if (!workerRes.ok && ["provider_rate_limit", "provider_transient", "runner_unavailable"].includes(workerRes.failureKind)) {
          for (const fb of st.assignment.fallbacks ?? []) {
            if (st.assignment.nodeBoundaryImmutable && currentWorktree) {
              // Gemini 4 계열은 노드 경계 전환을 위해 작업방을 새로 초기화
              await cleanupSiblingWorktree({ repoRoot: absRepo, runId, nodeId, worktreePath: currentWorktree.worktreePath, dataDir, env });
              st.attempts++;
              currentWorktree = await provisionSiblingWorktree({ repoRoot: absRepo, runId, nodeId, baseSha: nodeBaseSha, attempt: st.attempts, dataDir, env });
              st.worktreePath = currentWorktree.worktreePath;
              emit("NodeBoundaryFallback", { nodeId, from: `${st.assignment.model}:${st.assignment.effort}`, to: `${fb.model}:${fb.effort}` });
            }
            st.assignment = { ...fb, fallbacks: [] };
            const fbDir = hasWrite ? currentWorktree.worktreePath : absRepo;
            const fbDirective = buildWorkerDirectivePrompt({
              node, assignment: st.assignment, runGoal: goal, worktreeDir: fbDir, handoffReadPaths, handoffWritePath: st.handoffPath, repairBrief, env,
            });
            workerRes = await runExternalWorker({
              runner: fb.runner,
              model: fb.model,
              effort: fb.effort,
              prompt: fbDirective,
              cwd: fbDir,
              runId,
              nodeId,
              tmpDir: currentWorktree?.tmpDir || nodeTmpDir,
              readOnly: !hasWrite,
              signal,
              env,
              customExecutor,
            });
            if (workerRes.ok) break;
          }
        }

        // 워커 완료 주장은 무조건 불신(reported_done) -> 실물 검문소 진입
        st.status = "reported_done";
        let verifyFailure = null;
        let currentTree = "";

        if (!workerRes.ok) {
          verifyFailure = { failureKind: workerRes.failureKind || "worker_failed", error: workerRes.rawStderr || workerRes.output || "작업원 실행 실패" };
        } else if (hasWrite) {
          // 1. 쓰기 범위 밖 수정 폐기·적발 및 보호 점검 파일 차단
          const scopeAudit = await inspectAndScrubWorktreeScope({
            worktreePath: currentWorktree.worktreePath,
            baseSha: nodeBaseSha,
            writeScope: node.writeScope,
            protectedTests,
            allowTestMutation: Boolean(node.allowTestMutation),
            discardOutOfScope: true,
            env,
          });
          st.discardedOutOfScope = [...(st.discardedOutOfScope ?? []), ...scopeAudit.discarded];
          if (scopeAudit.hasProtectedViolation) {
            verifyFailure = { failureKind: "reward_hacking_detected", error: `보호 점검 파일 무단 수정 적발: ${scopeAudit.protectedTouched.join(", ")}` };
          } else if (scopeAudit.hasScopeViolation && node.strictScopeReject !== false) {
            verifyFailure = { failureKind: "scope_violation", error: `허용 쓰기 범위 밖 파일 수정 폐기됨: ${scopeAudit.outOfScope.join(", ")}` };
          }

          // 2. genius-harness verify 실물 검문 (tree_pre==tree_post, 눈속임 탐지, RevertProof, 오염 시 즉시 원복)
          if (!verifyFailure && node.verifyCmd) {
            const cleanBaseTreeRes = await runGitIsolated(currentWorktree.worktreePath, ["rev-parse", `${nodeBaseSha}^{tree}`], { env });
            const cleanBaseTree = cleanBaseTreeRes.ok ? cleanBaseTreeRes.stdout.trim() : "";
            const nBin = resolveNativeHarnessBinary(env);
            if (nBin.available) {
              const nv = await runNativeVerifyAsync({
                cwd: currentWorktree.worktreePath,
                commands: [node.verifyCmd],
                baseRef: nodeBaseSha,
                writeScope: node.writeScope,
                protectedTests,
                allowTestMutation: Boolean(node.allowTestMutation),
                allowUnstructured: true,
                restoreOnContaminate: cleanBaseTree,
                dataDir,
                env,
                signal,
              });
              st.nativeReceipt = nv.nativeReceipt ?? null;
              if (!nv.skipped && !nv.passed) {
                // 기준선에 이미 있던 동일 실패 시그니처인지 확인(보안·눈속임·Exit 86은 절대 면제 불가)
                const sigHash = normalizeErrorSignature(nv.error, "baseline_failure").hash;
                const isExemptBaseline = nv.failureKind === "verify_command_failed" && baseline.signatures.includes(sigHash);
                if (!isExemptBaseline) {
                  verifyFailure = { failureKind: nv.failureKind || "verify_command_failed", error: nv.error || "네이티브 실물 검증 실패" };
                }
              }
            } else {
              const fb = await runBuiltinFallbackVerifyAsync({
                worktreePath: currentWorktree.worktreePath,
                verifyCmd: node.verifyCmd,
                baseSha: nodeBaseSha,
                baselineSignatures: baseline.signatures,
                env,
                signal,
              });
              if (!fb.passed) {
                verifyFailure = { failureKind: fb.failureKind || "verify_command_failed", error: fb.error || "내장 실물 검증 실패" };
              }
            }
          }

          // 현재 작업방 트리 지문 기록(진동 탐지용)
          if (currentWorktree?.worktreePath && existsSync(currentWorktree.worktreePath)) {
            const stOut = (await runGitIsolated(currentWorktree.worktreePath, ["status", "--porcelain"], { env })).stdout;
            const dfOut = (await runGitIsolated(currentWorktree.worktreePath, ["diff", nodeBaseSha], { env })).stdout;
            currentTree = sha256(`${stOut}\n---\n${dfOut}`);
          }
        } else if (node.verifyCmd) {
          // 읽기/검증 노드 자체 verifyCmd 실행
          const childEnv = cleanGitEnv(env);
          delete childEnv.NODE_TEST_CONTEXT;
          const cmdRes = await runSubprocessAsync("sh", ["-c", node.verifyCmd], { cwd: execDir, env: childEnv, timeout: 120_000, signal });
          if (cmdRes.error || cmdRes.signal || cmdRes.status !== 0) {
            verifyFailure = { failureKind: "verify_command_failed", error: (cmdRes.stderr || cmdRes.stdout || `exit=${cmdRes.status}`).slice(0, 600) };
          }
        }

        if (!verifyFailure) {
          // 핸드오프 요약 보존
          const handoffText = existsSync(st.handoffPath)
            ? readFileSync(st.handoffPath, "utf8")
            : `# Node ${nodeId} Handoff\n\n- Model: ${st.assignment.model} (${st.assignment.effort})\n- Runner: ${st.assignment.runner}\n\n${workerRes.output || "완료"}\n`;
          writeFileAtomic(st.handoffPath, handoffText, 0o600);
          st.outputDigest = sha256(handoffText);
          st.output = workerRes.output;

          if (hasWrite) {
            // 비공개 인덱스 봉인 -> 단일 직렬 합류 창구 통과
            const sealed = await sealWorktreeToCommit({
              repoRoot: absRepo,
              worktreePath: currentWorktree.worktreePath,
              baseSha: nodeBaseSha,
              runId,
              nodeId,
              tmpDir: currentWorktree.tmpDir,
              env,
            });
            st.sealedCommit = sealed.commitOid;
            st.changedFiles = sealed.changedFiles;

            const merged = await mergeQueue.integrateNode({
              nodeId,
              nodeBaseSha,
              nodeCommit: sealed.commitOid,
              changedFiles: sealed.changedFiles,
              verifyCmd: node.integrationVerifyCmd || integrationVerifyCmd,
            });
            if (!merged.ok) {
              verifyFailure = { failureKind: merged.code || "merge_failed", error: merged.error || `병합 충돌: ${(merged.conflicts ?? []).join(", ")}` };
            } else {
              // 정리 직전 중앙 보관 폴더로 아티팩트·요약 먼저 회수 후 임시 작업방 제거
              const cleanRes = await cleanupSiblingWorktree({
                repoRoot: absRepo,
                runId,
                nodeId,
                worktreePath: currentWorktree.worktreePath,
                extraArtifacts: {
                  "handoff.md": handoffText,
                  "receipt.json": { nodeId, assignment: st.assignment, sealedCommit: sealed.commitOid, acceptedTip: merged.acceptedTip, nativeReceipt: st.nativeReceipt ?? null, discardedOutOfScope: st.discardedOutOfScope ?? [] },
                },
                dataDir,
                env,
              });
              st.archiveDir = cleanRes.archived.archiveDir;
              currentWorktree = null;
              st.status = "merged";
              st.timeline.finishedAtMs = Date.now();
              emit("NodeMerged", { nodeId, acceptedTip: merged.acceptedTip, changedFiles: sealed.changedFiles });
              persistState();
              return { ok: true, nodeId };
            }
          } else {
            const arch = archiveWorktreeArtifacts({
              repoRoot: absRepo,
              runId,
              nodeId,
              worktreePath: null,
              extraArtifacts: { "handoff.md": handoffText, "result.json": { nodeId, assignment: st.assignment, outputDigest: st.outputDigest } },
              dataDir,
            });
            st.archiveDir = arch.archiveDir;
            st.status = "accepted";
            st.timeline.finishedAtMs = Date.now();
            emit("NodeAccepted", { nodeId, outputDigest: st.outputDigest });
            persistState();
            return { ok: true, nodeId };
          }
        }

        // --- 실패 처리: 제자리 수리 대 새 출발 복구(Clean-Slate Discard) + 최대 4단 단조 모델 승격 ---
        const decision = decideRepairStrategy({
          failureKind: verifyFailure.failureKind,
          errorText: verifyFailure.error,
          currentTree,
          treeHistory: st.treeHistory,
          sigCounts: st.sigCounts,
          repairRound: st.repairRound,
          maxRepairRounds,
          originalGoal: node.prompt || goal,
        });
        st.sigCounts[decision.signature.hash] = decision.nextSigCount;
        if (currentTree) st.treeHistory.push(currentTree);
        st.repairHistory = [...(st.repairHistory ?? []), {
          round: st.repairRound + 1,
          action: decision.action,
          reason: decision.reason,
          failureKind: verifyFailure.failureKind,
          rootCause: decision.rootCause,
          modelBefore: st.assignment.model,
        }];

        if (decision.action === "escalate") {
          st.status = "failed";
          st.error = verifyFailure.error;
          st.timeline.finishedAtMs = Date.now();
          if (currentWorktree) {
            await cleanupSiblingWorktree({
              repoRoot: absRepo,
              runId,
              nodeId,
              worktreePath: currentWorktree.worktreePath,
              extraArtifacts: { "failure.json": { nodeId, error: verifyFailure.error, repairHistory: st.repairHistory } },
              dataDir,
              env,
            });
            currentWorktree = null;
          }
          emit("NodeFailed", { nodeId, error: verifyFailure.error, repairRounds: st.repairRound });
          persistState();
          return { ok: false, nodeId, error: verifyFailure.error };
        }

        st.repairRound++;
        repairBrief = decision.prompt;

        if (decision.action === "clean_slate") {
          // 오염된 임시 작업방과 대화를 즉시 폐기하고 깨끗한 초기 상태에서 새 출발 복구
          if (currentWorktree) {
            await cleanupSiblingWorktree({
              repoRoot: absRepo,
              runId,
              nodeId,
              worktreePath: currentWorktree.worktreePath,
              extraArtifacts: { [`discard-r${st.repairRound}.json`]: { reason: decision.reason, rootCause: decision.rootCause } },
              dataDir,
              env,
            });
            currentWorktree = null;
          }
          // 최대 4단계 단조 모델 승격
          st.escalationStep = Math.min(4, (st.escalationStep ?? 0) + 1);
          const nextAssign = escalateAssignment(st.assignment, {
            nextStep: st.escalationStep,
            availableRunners: plan.availableRunners,
            quotaStatus,
            confidentialMode,
            estimatedContextTokens: node.estimatedContextTokens ?? estimatedContextTokens,
            prompt: node.prompt || goal,
          });
          st.assignment = nextAssign;
          emit("NodeCleanSlateReset", {
            nodeId,
            round: st.repairRound,
            reason: decision.reason,
            escalatedTo: `${nextAssign.model}:${nextAssign.effort}`,
            rootCauseLen: decision.rootCause.length,
          });
        } else {
          // 단순 1회 실패: 제자리 수리 (Gemini 4 계열은 노드 내부 강도·모델 고정)
          assertImmutableMidNodeTransition(st.assignment, st.assignment);
          emit("NodeInPlaceRepair", { nodeId, round: st.repairRound, reason: decision.reason });
        }
        persistState();
      }
    } finally {
      if (currentWorktree) {
        try {
          await cleanupSiblingWorktree({ repoRoot: absRepo, runId, nodeId, worktreePath: currentWorktree.worktreePath, dataDir, env });
        } catch {}
      }
    }
  };

  // --- 동적 출발선 스케줄러 루프 (정적 웨이브 장벽 없음!) ---
  await new Promise((resolveLoop) => {
    const pump = () => {
      let launched = true;
      while (launched) {
        launched = false;
        for (let i = 0; i < readyQueue.length; i++) {
          const nid = readyQueue[i];
          const runner = nodeStates[nid].assignment.runner;
          if (!pool.canAcquire(runner)) continue;
          readyQueue.splice(i, 1);
          pool.acquire(runner);
          launched = true;
          const p = executeSingleNode(nid).then((res) => {
            pool.release(runner);
            runningPromises.delete(p);
            if (res.ok) {
              // 선행 노드가 합류하는 즉시 직계 후행 노드들의 inDegree 차감 -> 같은 틱에 즉시 출발!
              for (const childId of dependents.get(nid) ?? []) {
                const nxtDeg = Math.max(0, (inDegree.get(childId) ?? 1) - 1);
                inDegree.set(childId, nxtDeg);
                if (nxtDeg === 0 && nodeStates[childId].status === "pending") {
                  pushReady(childId);
                }
              }
            } else {
              markDescendantsSkipped(nid);
            }
            pump();
          }).catch((err) => {
            pool.release(runner);
            runningPromises.delete(p);
            nodeStates[nid].status = "failed";
            nodeStates[nid].error = String(err?.message ?? err);
            markDescendantsSkipped(nid);
            pump();
          });
          runningPromises.add(p);
          break;
        }
      }
      if (runningPromises.size === 0 && readyQueue.length === 0) {
        resolveLoop();
      }
    };
    pump();
  });

  // 4. 생산자 변경이 있으면 타사 모델 교차 검수 게이트 실행
  const allNodesArr = Object.values(nodeStates);
  const failedNodes = allNodesArr.filter((n) => n.status === "failed");
  const allChangedFiles = [...new Set(allNodesArr.flatMap((n) => n.changedFiles ?? []))];
  let crossReview = null;
  if (failedNodes.length === 0 && enableCrossReview && allChangedFiles.length > 0 && (reviewExecutor || customExecutor === null)) {
    const producerAssignments = allNodesArr.filter((n) => (n.changedFiles?.length ?? 0) > 0).map((n) => n.assignment);
    const diffRes = await runGitIsolated(absRepo, ["diff", "--stat", baseSha, mergeQueue.acceptedTip], { env });
    crossReview = await runCrossFamilyReviewGate({
      repoRoot: absRepo,
      runId,
      producerAssignments,
      diffSummary: diffRes.stdout,
      changedFiles: allChangedFiles,
      availableRunners: plan.availableRunners,
      quotaStatus,
      confidentialMode,
      env,
      reviewExecutor,
    });
    emit("CrossFamilyReviewFinished", { verdict: crossReview.verdict, rounds: crossReview.rounds.length });
  }

  // 5. 최종 안전 착륙(메인 작업 폴더 반영)
  let landing = { ok: true, landed: false, reason: "skipped" };
  if (failedNodes.length === 0 && (!crossReview || crossReview.ok) && autoLand && allChangedFiles.length > 0) {
    landing = await mergeQueue.landToWorkspace({ mode: landMode });
    emit("RunLanded", landing);
  }

  const allOk = failedNodes.length === 0 && (!crossReview || crossReview.ok) && landing.ok;
  state.status = allOk ? "completed" : (crossReview && !crossReview.ok ? "review_rejected" : "failed");
  state.crossReview = crossReview;
  state.landing = landing;
  state.finishedAt = new Date().toISOString();
  emit("RunFinished", { status: state.status, acceptedTip: mergeQueue.acceptedTip, changedFiles: allChangedFiles });
  persistState();

  return {
    ok: allOk,
    runId,
    status: state.status,
    mode: plan.mode,
    baseSha,
    acceptedTip: mergeQueue.acceptedTip,
    baseline,
    changedFiles: allChangedFiles,
    nodes: nodeStates,
    crossReview,
    landing,
    statePath: paths.statePath,
    walPath: paths.walPath,
  };
}

// --- 지문 대조 기반 부분 재실행: retry & amend ---
export async function retryUlwRun({
  repoRoot = process.cwd(),
  runId,
  nodeIds = null,
  promptPatch = null,
  dataDir = defaultDataDir(),
  env = process.env,
  customExecutor = null,
  reviewExecutor = null,
  enableCrossReview = true,
  autoLand = true,
} = {}) {
  const absRepo = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const prev = loadUlwRunState({ repoRoot: absRepo, runId, dataDir });
  if (!prev) return { ok: false, code: "ERR_RUN_NOT_FOUND", error: `실행 기록을 찾을 수 없습니다: ${runId}` };
  if (prev.status === "running") return { ok: false, code: "ERR_RUN_STILL_ACTIVE", error: "실행 중인 작업은 정착 후 retry할 수 있습니다." };

  const targetSet = nodeIds?.length ? new Set(nodeIds) : null;
  const completedIds = Object.values(prev.nodes)
    .filter((n) => n.status === "merged" || n.status === "accepted")
    .map((n) => n.id);
  if (targetSet) {
    for (const tid of targetSet) {
      if (completedIds.includes(tid)) {
        return { ok: false, code: "ERR_NODE_NOT_RETRYABLE", error: `이미 완료된 노드(${tid})는 retry할 수 없습니다. amend를 사용하세요.` };
      }
    }
  }
  const patchedNodes = prev.definitionNodes.map((n) => {
    if (promptPatch && targetSet?.size === 1 && targetSet.has(n.id)) {
      return { ...n, prompt: promptPatch };
    }
    return n;
  });
  return runUlwGraph({
    repoRoot: absRepo,
    runId,
    goal: prev.goal,
    nodes: patchedNodes,
    dataDir,
    env,
    customExecutor,
    reviewExecutor,
    enableCrossReview,
    autoLand,
    existingState: prev,
    preserveCompletedNodeIds: completedIds,
  });
}

export async function amendUlwRun({
  repoRoot = process.cwd(),
  runId,
  nodes = [],
  goal = null,
  dataDir = defaultDataDir(),
  env = process.env,
  customExecutor = null,
  reviewExecutor = null,
  enableCrossReview = true,
  autoLand = true,
} = {}) {
  const absRepo = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const prev = loadUlwRunState({ repoRoot: absRepo, runId, dataDir });
  if (!prev) return { ok: false, code: "ERR_RUN_NOT_FOUND", error: `실행 기록을 찾을 수 없습니다: ${runId}` };
  if (prev.status === "running") return { ok: false, code: "ERR_AMEND_RUNNING_NODE", error: "실행 중인 작업은 정착 후 amend할 수 있습니다." };

  // 위상 순서대로 머클 지문을 비교해 변경되지 않은 기완료 노드만 보존, 변경·추가 노드와 그 전이적 후손만 재실행
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const dirty = new Set();
  const preserved = new Set();
  const visited = new Set();

  const evaluateNode = (id) => {
    if (visited.has(id)) return dirty.has(id);
    visited.add(id);
    const n = byId.get(id);
    if (!n) return true;
    const prevNode = prev.nodes?.[id];
    let upstreamDirty = false;
    const upstreamDigests = {};
    for (const dep of n.dependsOn ?? []) {
      if (evaluateNode(dep)) upstreamDirty = true;
      upstreamDigests[dep] = prev.nodes?.[dep]?.outputDigest ?? "";
    }
    const prevDone = prevNode && (prevNode.status === "merged" || prevNode.status === "accepted");
    const newMerkle = computeNodeMerkleKey(n, upstreamDigests);
    if (!prevDone || upstreamDirty || prevNode.merkleKey !== newMerkle) {
      dirty.add(id);
      return true;
    }
    preserved.add(id);
    return false;
  };
  for (const n of nodes) evaluateNode(n.id);

  const res = await runUlwGraph({
    repoRoot: absRepo,
    runId,
    goal: goal ?? prev.goal,
    nodes,
    dataDir,
    env,
    customExecutor,
    reviewExecutor,
    enableCrossReview,
    autoLand,
    existingState: prev,
    preserveCompletedNodeIds: [...preserved],
  });
  return { ...res, preservedNodeIds: [...preserved], rerunNodeIds: [...dirty] };
}

export function inspectUlwReadiness({ env = process.env, root = process.cwd() } = {}) {
  const runners = detectAvailableRunners(env);
  const nativeBin = resolveNativeHarnessBinary(env);
  const pstack = readPstackSheets(env);
  const hamModeSkillPath = join(resolve(root), "skills", "ham-mode", "SKILL.md");
  const squadSkillPath = join(resolve(root), "skills", "squad", "SKILL.md");
  const hamModeSkillExists = existsSync(hamModeSkillPath);
  const squadSkillExists = existsSync(squadSkillPath);
  const skillExists = hamModeSkillExists && squadSkillExists;
  const availableRunnerCount = Object.values(runners).filter((r) => r.available).length;
  return {
    ok: ALLOWED_MODEL_IDS.length === 5 && skillExists,
    fiveModels: ALLOWED_MODEL_IDS,
    skillExists,
    hamModeSkillExists,
    squadSkillExists,
    runners,
    availableRunnerCount,
    geniusHarness: { available: nativeBin.available, path: nativeBin.path, mode: nativeBin.mode },
    pstackSheets: {
      presentCount: pstack.presentCount,
      totalCount: pstack.totalCount,
      allAligned: pstack.allAligned,
      byRuntime: Object.fromEntries(Object.entries(pstack.sheets).map(([k, v]) => [k, { exists: v.exists, aligned: v.aligned, path: v.path }])),
    },
  };
}

export function spawnDetachedUlwRun({
  repoRoot = process.cwd(),
  specObj,
  runId = `ulw-${Date.now().toString(36)}`,
  dataDir = defaultDataDir(),
  env = process.env,
} = {}) {
  const absRepo = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const paths = runStorePaths(absRepo, runId, dataDir);
  ensureDir(paths.dir, 0o700);
  const specPath = join(paths.dir, "spec.json");
  writeJsonAtomic(specPath, { ...specObj, runId }, 0o600);
  const serverPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mcp", "server.mjs");
  const child = spawn(process.execPath, [
    serverPath, "--cli", "squad", "run",
    "--cwd", absRepo,
    "--data-dir", resolve(dataDir),
    "--run-id", runId,
    "--spec", specPath,
  ], {
    cwd: absRepo,
    env: cleanGitEnv(env),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return { ok: true, detached: true, runId, pid: child.pid ?? null, specPath, statePath: paths.statePath };
}

function readJsonArg(rawOrPath) {
  const s = String(rawOrPath ?? "").trim();
  if (!s) return null;
  if (s.startsWith("{") || s.startsWith("[")) return safeParseJson(s, null);
  const abs = resolve(s);
  if (hasUnsafePathSymlink(abs)) throw Object.assign(new Error("심볼릭 링크 입력 파일 금지"), { code: "ERR_SYMLINK_FORBIDDEN" });
  return readJsonSafe(abs, null, 8 * 1024 * 1024);
}

export async function runCliUlw(argv = [], { silent = false, env = process.env } = {}) {
  const sub = argv[0] || "runners";
  const emit = (payload, code = 0) => {
    if (!silent) process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return { code, payload };
  };
  let cwd = process.cwd(), dataDir = defaultDataDir(), runId = "", specArg = "", name = "", scope = "project", suffix, detach = false, noLand = false, noReview = false, noQuota = false;
  const vars = {};
  const sub2 = sub === "library" ? (argv[1] || "list") : null;
  const startIdx = sub === "library" ? 2 : 1;
  for (let i = startIdx; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--detach") { detach = true; continue; }
    if (k === "--no-land") { noLand = true; continue; }
    if (k === "--no-review") { noReview = true; continue; }
    if (k === "--no-quota-guard") { noQuota = true; continue; }
    const v = argv[i + 1];
    if (v === undefined) return emit({ ok: false, error: `옵션 값 누락: ${k}` }, 1);
    if (k === "--cwd") cwd = v;
    else if (k === "--data-dir") dataDir = v;
    else if (k === "--run-id" || k === "--run") runId = v;
    else if (k === "--spec" || k === "--file") specArg = v;
    else if (k === "--name") name = v;
    else if (k === "--scope") scope = v;
    else if (k === "--suffix") suffix = v;
    else if (k === "--var") {
      const eq = v.indexOf("=");
      if (eq > 0) vars[v.slice(0, eq)] = v.slice(eq + 1);
    } else return emit({ ok: false, error: `알 수 없는 옵션: ${k}` }, 1);
    i++;
  }
  const root = resolve(cwd), dDir = resolve(dataDir);
  if (hasUnsafePathSymlink(root) || hasUnsafePathSymlink(dDir)) return emit({ ok: false, error: "심볼릭 링크 경로는 허용되지 않습니다." }, 1);

  try {
    if (sub === "runners") {
      const info = inspectUlwReadiness({ env, root });
      const quota = noQuota ? null : await probeNativeQuotaAsync({ env });
      return emit({ ...info, quota }, info.ok ? 0 : 1);
    }
    if (sub === "status") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const st = loadUlwRunState({ repoRoot: root, runId, dataDir: dDir });
      return emit(st ? { ok: true, state: st } : { ok: false, code: "ERR_RUN_NOT_FOUND", error: `실행 기록 없음: ${runId}` }, st ? 0 : 1);
    }
    if (sub === "plan") {
      const spec = readJsonArg(specArg);
      if (!spec) return emit({ ok: false, error: "유효한 --spec JSON이 필요합니다." }, 1);
      const res = planUlwRun({ ...spec, env });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "run") {
      const spec = readJsonArg(specArg);
      if (!spec) return emit({ ok: false, error: "유효한 --spec JSON이 필요합니다." }, 1);
      const effRunId = runId || spec.runId || spec.key || `ulw-${Date.now().toString(36)}`;
      if (detach) {
        const bg = spawnDetachedUlwRun({ repoRoot: root, specObj: spec, runId: effRunId, dataDir: dDir, env });
        return emit(bg, bg.ok ? 0 : 1);
      }
      const res = await runUlwGraph({
        ...spec,
        repoRoot: root,
        runId: effRunId,
        dataDir: dDir,
        autoLand: noLand ? false : (spec.autoLand ?? true),
        enableCrossReview: noReview ? false : (spec.enableCrossReview ?? true),
        quotaGuard: noQuota ? false : (spec.quotaGuard ?? true),
        env,
      });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "retry") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const spec = specArg ? readJsonArg(specArg) : {};
      const res = await retryUlwRun({
        repoRoot: root,
        runId,
        nodeIds: spec?.nodeIds ?? null,
        promptPatch: spec?.promptPatch ?? null,
        dataDir: dDir,
        autoLand: !noLand,
        enableCrossReview: !noReview,
        env,
      });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "amend") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const spec = readJsonArg(specArg);
      if (!spec?.nodes) return emit({ ok: false, error: "수정된 nodes가 포함된 --spec JSON이 필요합니다." }, 1);
      const res = await amendUlwRun({
        repoRoot: root,
        runId,
        nodes: spec.nodes,
        goal: spec.goal ?? null,
        dataDir: dDir,
        autoLand: !noLand,
        enableCrossReview: !noReview,
        env,
      });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "synthesize") {
      const spec = readJsonArg(specArg);
      if (!spec?.shards) return emit({ ok: false, error: "shards가 포함된 --spec JSON이 필요합니다." }, 1);
      const res = await runTwoStageLosslessSynthesis({ repoRoot: root, shards: spec.shards, clusterSize: spec.clusterSize, env });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "library") {
      if (sub2 === "list") return emit(listGraphTemplates({ cwd: root, env }), 0);
      if (sub2 === "save") {
        const defn = readJsonArg(specArg);
        const res = saveGraphTemplate({ name, definition: defn, scope, cwd: root, env });
        return emit(res, res.ok ? 0 : 1);
      }
      if (sub2 === "load") {
        const res = loadGraphTemplate({ name, vars, suffix, cwd: root, env });
        return emit(res, res.ok ? 0 : 1);
      }
      if (sub2 === "delete") {
        const res = deleteGraphTemplate({ name, scope, cwd: root, env });
        return emit(res, res.ok ? 0 : 1);
      }
      return emit({ ok: false, error: `지원하지 않는 library 서브커맨드: ${sub2}` }, 1);
    }
    return emit({ ok: false, error: `지원하지 않는 ulw 서브커맨드: ${sub}` }, 1);
  } catch (err) {
    return emit({ ok: false, code: err?.code || "ERR_ULW_CLI", error: String(err?.message ?? err) }, 1);
  }
}
