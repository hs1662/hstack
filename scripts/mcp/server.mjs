#!/usr/bin/env node

import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { appendAuditRecord, readGovernanceConfig, resolveSchemaRegister } from "../governance/audit-log.mjs";
import {
  DEFAULT_POLLUTION_THRESHOLDS,
  HANDOFF_COPY,
  PASSING_VERDICTS,
  REGISTER_COPY,
  computeEffectiveContextTokens,
} from "../governance/constants.mjs";
import { decideGate } from "../governance/decide-gate.mjs";
import { detectTestInfrastructure, readFactLedger, readGitLedger, snapshotWorkingTree } from "../governance/fact-ledger.mjs";
import {
  clearHandoffSnapshots,
  computeWorkspaceKey,
  isHandoffPinOwner,
  listHandoffSnapshots,
  listPinnedSnapshots,
  loadHandoffSnapshot,
  mergeShellWrittenFiles,
  pinSnapshot,
  readSessionState,
  resolveEffectiveConversationKey,
  saveAutoCheckpoint,
  saveGateSnapshot,
  saveHandoffSnapshot,
  unpinSnapshot,
} from "../governance/handoff-store.mjs";
import { resolveAuditEscalationMode } from "../governance/risk-classifier.mjs";
import { runHamPlan } from "../ham/plan.mjs";
import { computeTurnReceipt } from "../ham/receipt.mjs";
import { readPlan } from "../ham/runs.mjs";
import { isDirectExecution, resolvePluginDataDir } from "../hook-io.mjs";
import { consumeMcpContext } from "../host/mcp-session.mjs";
import { detectHost } from "../host/host-adapter.mjs";
import { queryPersistentImmuneBoost, recordPersistentAntigen } from "../v1/antigen-store.mjs";
import { computeOutcomeReward, extractTierContext } from "../v1/contextual-bandit.mjs";

// Latest first. 2025-03-26 is what the Antigravity client sends; none of these needs batch requests from us.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "hstack-gate", version: "1.0.0" };
const PUBLIC_ARG_KEYS = new Set([
  "modified_files",
  "inspected_files",
  "verification_runs",
  "unverified_scope",
  "self_assessment",
]);
const HANDOFF_ARG_KEYS = new Set([
  "action",
  "snapshot_id",
  "pin_owner",
  "objective",
  "verified_facts",
  "failed_approaches",
  "remaining_tasks",
  "open_risks",
]);
const ALLOWED_OUTCOMES = new Set(["pass", "fail", "not_applicable"]);
const HANDOFF_ACTIONS = ["save", "load", "list", "pin", "unpin", "list_pinned", "clear"];
const ALLOWED_HANDOFF_ACTIONS = new Set(HANDOFF_ACTIONS);
const VERIFICATION_RUN_KEYS = new Set(["command", "outcome", "reason_if_na"]);

export function buildVerifyCompletionTool(register) {
  const copy = REGISTER_COPY[register] ?? REGISTER_COPY.neutral;
  return {
    name: "verify_completion",
    description: copy.toolDescription,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "modified_files",
        "inspected_files",
        "verification_runs",
        "unverified_scope",
        "self_assessment",
      ],
      properties: {
        modified_files: {
          type: "array",
          items: { type: "string" },
          description: copy.paramDescriptions.modified_files,
        },
        inspected_files: {
          type: "array",
          items: { type: "string" },
          description: copy.paramDescriptions.inspected_files,
        },
        verification_runs: {
          type: "array",
          description: copy.paramDescriptions.verification_runs,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["command", "outcome"],
            properties: {
              command: {
                type: "string",
                description: "실행한 검증 명령 원문입니다.",
              },
              outcome: {
                type: "string",
                enum: ["pass", "fail", "not_applicable"],
                description: "실행 결과 구분입니다.",
              },
              reason_if_na: {
                type: "string",
                description: "해당 없음으로 보고할 때의 구체적 사유입니다.",
              },
            },
          },
        },
        unverified_scope: {
          type: "array",
          items: { type: "string" },
          description: copy.paramDescriptions.unverified_scope,
        },
        self_assessment: {
          type: "string",
          description: copy.paramDescriptions.self_assessment,
        },
      },
    },
  };
}

export function buildManageHandoffTool() {
  return {
    name: "manage_handoff",
    description: HANDOFF_COPY.toolDescription,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: HANDOFF_ACTIONS,
          description: `${HANDOFF_COPY.actionDescription} 보존 지정·해제·목록을 지원하며, \`clear\`는 보존 지정이 없는 스냅샷만 삭제합니다.`,
        },
        snapshot_id: {
          type: "string",
          description: HANDOFF_COPY.snapshotIdDescription,
        },
        pin_owner: {
          type: "string",
          description: "저장 시 보존을 함께 지정하거나 보존을 지정·해제할 때 사용하는 소유자 식별자입니다.",
        },
        objective: {
          type: "string",
          description: HANDOFF_COPY.objectiveDescription,
        },
        verified_facts: {
          type: "array",
          items: { type: "string" },
          description: HANDOFF_COPY.verifiedFactsDescription,
        },
        failed_approaches: {
          type: "array",
          items: { type: "string" },
          description: HANDOFF_COPY.failedApproachesDescription,
        },
        remaining_tasks: {
          type: "array",
          items: { type: "string" },
          description: HANDOFF_COPY.remainingTasksDescription,
        },
        open_risks: {
          type: "array",
          items: { type: "string" },
          description: HANDOFF_COPY.openRisksDescription,
        },
      },
    },
  };
}

const pathList = (description) => ({ type: "array", items: { type: "string" }, description });

export function buildHamPlanTool() {
  return {
    name: "ham_plan",
    description: "ham-mode 계획을 저장하고 오라클을 고정하거나 Tier 3 Run의 수리 여부를 판정합니다. 오라클 명령은 실행하지 않습니다.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["plan", "pin", "converge"], description: "plan은 quark로 계획을 세우고 pin은 Tier 2 오라클을 고정합니다. converge는 Tier 3 Run을 직접 읽어 land, repair, stop을 판정합니다(턴당 4회)." },
        run_id: { type: "string", description: "converge에 필요한 이 턴의 runId입니다. Tier 3 계획이 알려 준 값을 그대로 씁니다." },
        unit: { type: "string", description: "pin에서 고정할 단위 id입니다. 생략하면 오라클이 있는 단위를 모두 고정합니다." },
        quark: {
          type: "object",
          additionalProperties: false,
          required: ["goal", "units"],
          description: "끝났을 때의 목표와 쓰기 단위 목록입니다. 직렬화 크기는 16,384바이트 이하입니다.",
          properties: {
            goal: { type: "string", description: "끝났을 때 참이어야 하는 한 문장입니다." },
            constraints: { type: "array", items: { type: "string" }, description: "깨면 안 되는 제약입니다." },
            assumptions: {
              type: "array",
              description: "틀리면 계획이 무너지는 전제와 그것을 뒤집을 확인 방법입니다.",
              items: { type: "object", additionalProperties: false, required: ["claim", "falsifier"],
                properties: { claim: { type: "string" }, falsifier: { type: "string" } } },
            },
            units: {
              type: "array",
              description: "쓰기 단위 16개까지입니다. 읽기만 하는 일은 단위가 아닙니다.",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "writeScope"],
                properties: {
                  id: { type: "string", description: "소문자로 시작하는 32자 이하 식별자입니다." },
                  writeScope: pathList("바꿀 저장소 상대 경로입니다."),
                  readScope: pathList("읽기만 하는 저장소 상대 경로입니다."),
                  dependsOn: { type: "array", items: { type: "string" }, description: "먼저 끝나야 하는 단위 id입니다." },
                  gateArgv: { type: "array", items: { type: "string" }, description: "통과하면 단위가 끝난 것으로 보는 명령 인자 배열입니다." },
                  oracleScope: pathList("gateArgv가 읽는 테스트 경로입니다. gateArgv가 있으면 필수입니다."),
                  expect: { type: "string", enum: ["red", "green"], description: "새 동작이면 red, 동작 보존이면 green입니다." },
                  timeoutMs: { type: "integer" },
                  estimatedMinutes: { type: "integer", description: "단위가 둘 이상이면 적습니다." },
                  prompt: { type: "string", description: "작업자 지시문입니다. 비우면 목표와 경로로 채웁니다." },
                },
              },
            },
            signals: {
              type: "object",
              additionalProperties: false,
              properties: { publicApi: { type: "boolean" }, stateMachine: { type: "boolean" }, schema: { type: "boolean" } },
            },
          },
        },
      },
    },
  };
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validatePublicArgs(publicArgs) {
  const errors = [];
  const unknownKeys = Object.keys(publicArgs).filter((key) => !PUBLIC_ARG_KEYS.has(key));
  if (unknownKeys.length > 0) {
    errors.push(`허용되지 않은 입력 필드가 포함되었습니다: ${unknownKeys.map((k) => `\`${k}\``).join(", ")}`);
  }
  if (!isStringArray(publicArgs.modified_files)) {
    errors.push("수정 파일 목록은 문자열 배열로 전달해야 합니다.");
  }
  if (!isStringArray(publicArgs.inspected_files)) {
    errors.push("열람 파일 목록은 문자열 배열로 전달해야 합니다.");
  }
  if (!Array.isArray(publicArgs.verification_runs)) {
    errors.push("검증 실행 목록은 객체 배열로 전달해야 합니다.");
  } else {
    for (let i = 0; i < publicArgs.verification_runs.length; i += 1) {
      const item = publicArgs.verification_runs[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`검증 실행 목록 ${i + 1}번째 항목이 올바른 객체 형식이 아닙니다.`);
        continue;
      }
      const extraRunKeys = Object.keys(item).filter((key) => !VERIFICATION_RUN_KEYS.has(key));
      if (extraRunKeys.length > 0) {
        errors.push(`검증 실행 목록 ${i + 1}번째 항목에 허용되지 않은 필드가 있습니다: ${extraRunKeys.map((k) => `\`${k}\``).join(", ")}`);
      }
      if (typeof item.command !== "string") {
        errors.push(`검증 실행 목록 ${i + 1}번째 항목의 실행 명령은 문자열이어야 합니다.`);
      }
      if (typeof item.outcome !== "string" || !ALLOWED_OUTCOMES.has(item.outcome)) {
        errors.push(`검증 실행 목록 ${i + 1}번째 항목의 결과 구분이 올바르지 않습니다.`);
      }
      if (item.reason_if_na !== undefined && typeof item.reason_if_na !== "string") {
        errors.push(`검증 실행 목록 ${i + 1}번째 항목의 미적용 사유는 문자열이어야 합니다.`);
      }
    }
  }
  if (!isStringArray(publicArgs.unverified_scope)) {
    errors.push("미검증 범위 목록은 문자열 배열로 전달해야 합니다.");
  }
  if (typeof publicArgs.self_assessment !== "string") {
    errors.push("자가 평가 설명은 문자열로 전달해야 합니다.");
  }
  return errors;
}

function validateHandoffArgs(publicArgs) {
  const errors = [];
  const unknownKeys = Object.keys(publicArgs).filter((key) => !HANDOFF_ARG_KEYS.has(key));
  if (unknownKeys.length > 0) {
    errors.push(`허용되지 않은 입력 필드가 포함되었습니다: ${unknownKeys.map((k) => `\`${k}\``).join(", ")}`);
  }
  if (typeof publicArgs.action !== "string" || !ALLOWED_HANDOFF_ACTIONS.has(publicArgs.action)) {
    errors.push(`핸드오프 동작은 ${HANDOFF_ACTIONS.map((action) => `\`${action}\``).join(", ")} 가운데 하나여야 합니다.`);
    return errors;
  }
  if (publicArgs.snapshot_id !== undefined && typeof publicArgs.snapshot_id !== "string") {
    errors.push("스냅샷 식별자는 문자열로 전달해야 합니다.");
  }
  const changesPin = publicArgs.action === "pin" || publicArgs.action === "unpin";
  if (changesPin && !publicArgs.snapshot_id?.trim?.()) {
    errors.push("보존 지정과 해제에는 스냅샷 식별자가 필요합니다.");
  }
  if ((changesPin || publicArgs.pin_owner !== undefined) && !isHandoffPinOwner(publicArgs.pin_owner)) {
    errors.push("보존 소유자는 영문자 또는 숫자로 시작하는 128자 이하의 식별자여야 합니다.");
  }
  if (publicArgs.pin_owner !== undefined && !changesPin && publicArgs.action !== "save") {
    errors.push("보존 소유자는 저장, 보존 지정 또는 해제에만 사용할 수 있습니다.");
  }
  if (publicArgs.action === "clear" && publicArgs.snapshot_id !== undefined) {
    errors.push("정리는 작업 공간 전체에 적용되며 개별 스냅샷 식별자를 받지 않습니다.");
  }
  if (publicArgs.action === "save") {
    if (typeof publicArgs.objective !== "string" || publicArgs.objective.trim().length === 0) {
      errors.push("저장 시 작업 목표는 비어 있지 않은 문자열로 전달해야 합니다.");
    }
    if (!isStringArray(publicArgs.verified_facts)) {
      errors.push("저장 시 확인된 사실 목록은 문자열 배열로 전달해야 합니다.");
    }
    if (!isStringArray(publicArgs.failed_approaches)) {
      errors.push("저장 시 실패 접근 목록은 문자열 배열로 전달해야 합니다.");
    }
    if (!isStringArray(publicArgs.remaining_tasks)) {
      errors.push("저장 시 남은 작업 목록은 문자열 배열로 전달해야 합니다.");
    }
    if (publicArgs.open_risks !== undefined && !isStringArray(publicArgs.open_risks)) {
      errors.push("열린 위험 목록은 문자열 배열로 전달해야 합니다.");
    }
  }
  return errors;
}

function buildValidationRejectionReceipt(register, errors) {
  const copy = REGISTER_COPY[register] ?? REGISTER_COPY.neutral;
  return [
    copy.headers.REJECT,
    "완료 검증 입력 형식이 올바르지 않아 대조를 진행할 수 없습니다. 아래 항목을 바로잡아 다시 호출해 주세요.",
    ...errors.map((err) => `- ${err}`),
  ].join("\n");
}

function buildHandoffErrorText(errors) {
  return [
    "[핸드오프 처리 오류]",
    "핸드오프 입력 형식을 확인해 주세요.",
    ...errors.map((err) => `- ${err}`),
  ].join("\n");
}

function makeRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function makeRpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function createMcpServerHandler(options = {}) {
  const dataDir = options.dataDir;
  const schemaRegister = options.register ?? resolveSchemaRegister(dataDir);
  const verifyTool = buildVerifyCompletionTool(schemaRegister);
  const handoffTool = buildManageHandoffTool();
  const claude = detectHost() === "claude-code";
  const hamPlanTool = buildHamPlanTool();
  const tools = [verifyTool, handoffTool, hamPlanTool];
  if (claude) {
    for (const tool of tools) {
      tool.inputSchema.properties._hstackContext = { type: "string", description: "호스트 전용 필드입니다. 생략하세요." };
    }
  }

  function extractSession(safeArgs) {
    const { _session, toolSummary: _ignoredToolSummary, ...publicArgs } = safeArgs;
    const sessionObj = _session && typeof _session === "object" && !Array.isArray(_session) ? _session : null;
    return {
      publicArgs,
      sessionObj,
      conversationId: typeof sessionObj?.conversationId === "string" ? sessionObj.conversationId.trim() : "",
      transcriptPath: typeof sessionObj?.transcriptPath === "string" ? sessionObj.transcriptPath.trim() : "",
      cwd: typeof sessionObj?.cwd === "string" && sessionObj.cwd.trim().length > 0 ? sessionObj.cwd : "",
    };
  }

  function handleVerifyCompletion(rawArgs) {
    const safeArgs = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    const { publicArgs, sessionObj, conversationId, transcriptPath, cwd } = extractSession(safeArgs);

    const validationErrors = validatePublicArgs(publicArgs);
    if (validationErrors.length > 0) {
      return {
        content: [{ type: "text", text: buildValidationRejectionReceipt(schemaRegister, validationErrors) }],
        isError: false,
      };
    }

    const roundMs = (startMs) => Math.max(0, Math.round((performance.now() - startMs) * 10) / 10);

    const skipNoSession = ({ ledgerScanMs = null, gitScanMs = null } = {}) => {
      const decision = decideGate(publicArgs, { sessionMissing: true, register: schemaRegister });
      appendAuditRecord(
        {
          ts: new Date().toISOString(),
          event: "gate_verify",
          eventType: "gate_verify",
          conversationId,
          turnStartStepIndex: 0,
          attemptInTurn: 1,
          schemaRegister,
          verdict: decision.verdict,
          riskTier: decision.risk.tier,
          preflight: { ...decision.preflight, mode: decision.preflightMode ?? "none" },
          blockedRules: decision.blockedRules,
          warnedRules: decision.warnedRules,
          metrics: {
            ...decision.metrics,
            inputTokens: null,
            cacheReadTokens: null,
            outputTokens: null,
            ledgerScanMs,
            gitScanMs,
          },
        },
        dataDir,
      );
      return {
        content: [{ type: "text", text: decision.receiptText }],
        isError: false,
      };
    };

    if (!sessionObj || transcriptPath.length === 0) {
      return skipNoSession();
    }

    const gitScanStart = performance.now();
    const gitLedger = readGitLedger(cwd);
    const gitScanMs = roundMs(gitScanStart);

    const ledgerScanStart = performance.now();
    const ledger = readFactLedger(transcriptPath, cwd, gitLedger.gitRoot || "");
    const ledgerScanMs = roundMs(ledgerScanStart);
    if (!ledger.transcriptAvailable) {
      return skipNoSession({ ledgerScanMs, gitScanMs });
    }
    const conversationKey = resolveEffectiveConversationKey(conversationId, cwd);
    mergeShellWrittenFiles(ledger, {
      conversationKey,
      cwd,
      dirtyFiles: gitLedger.gitDirtyFiles,
      dirtyFilesAvailable: gitLedger.dirtyFilesAvailable,
      diffNumstat: gitLedger.diffNumstat,
      dataDir,
    });
    const testInfra = detectTestInfrastructure(cwd, gitLedger.gitRoot || null);
    const governanceConfig = readGovernanceConfig(dataDir);
    const auditEscalation = resolveAuditEscalationMode(dataDir, governanceConfig);
    const sessionState = conversationId ? readSessionState(conversationId, dataDir) : null;
    const pollutionAlert = Boolean(sessionState?.pollutionAlert);

    // A turn with a ham plan is judged by its receipt only, so dropping arguments cannot reach the transcript checks.
    const receipt = computeTurnReceipt({ dataDir: dataDir ?? resolvePluginDataDir(), conversationKey, turn: ledger.turnStartStepIndex });
    const finish = result => finishVerifyCompletion(result, { publicArgs, ledger, gitLedger, testInfra, cwd, governanceConfig,
      auditEscalation, pollutionAlert, conversationKey, conversationId, ledgerScanMs, gitScanMs });
    return receipt instanceof Promise ? receipt.then(finish) : finish(receipt);
  }

  function finishVerifyCompletion(receipt, { publicArgs, ledger, gitLedger, testInfra, cwd, governanceConfig,
    auditEscalation, pollutionAlert, conversationKey, conversationId, ledgerScanMs, gitScanMs }) {
    const effectiveDataDir = dataDir ?? resolvePluginDataDir();
    let antigenBoost = null;
    if (cwd && ledger.turnCodeWrittenFiles.size > 0) {
      try {
        antigenBoost = queryPersistentImmuneBoost({
          cwd,
          gitRoot: gitLedger.gitRoot || "",
          dataDir: effectiveDataDir,
          paths: [...ledger.turnCodeWrittenFiles],
        });
      } catch {
      }
    }
    const decision = decideGate(publicArgs, {
      ledger,
      gitLedger,
      testInfra,
      cwd,
      register: schemaRegister,
      sessionMissing: false,
      governanceConfig,
      auditEscalation,
      pollutionAlert,
      receipt,
      antigenBoost,
    });
    if (receipt) decision.receiptText = `HSTACK-RECEIPT v1 ${receipt.verdict} ${receipt.digest || "-"}\n${decision.receiptText}`;

    // Record persistent antigens on gate rejections for code edits.
    if (cwd && decision.verdict === "REJECT" && ledger.turnCodeWrittenFiles.size > 0) {
      const relevantRules = (decision.blockedRules ?? []).filter((r) =>
        r === "R8_AUDIT_REJECTED" || r === "R3_CONCEALED_FAILURE" || r === "R10_RECEIPT" || r === "R2_STALE_VERIFICATION",
      );
      if (relevantRules.length > 0) {
        for (const filePath of [...ledger.turnCodeWrittenFiles].slice(0, 16)) {
          for (const rule of relevantRules) {
            recordPersistentAntigen({
              cwd,
              gitRoot: gitLedger.gitRoot || "",
              dataDir: effectiveDataDir,
              path: filePath,
              signature: `gate_reject:${rule}`,
              severity: rule === "R8_AUDIT_REJECTED" ? 1.5 : 1.0,
            });
          }
        }
      }
    }

    // Stop dates later shell-made tree changes against the tree the last passing verify_completion saw.
    if (cwd && PASSING_VERDICTS.has(decision.verdict)) {
      const priorPassCount = ledger.turnGateAttempts.filter((attempt) => PASSING_VERDICTS.has(attempt.verdict)).length;
      saveGateSnapshot({ conversationId: conversationKey, snapshot: snapshotWorkingTree(cwd), dataDir, gatePassCount: priorPassCount + 1 });
      const effectiveCtxTokens = computeEffectiveContextTokens(ledger.latestTokens) ?? 0;
      const hardThreshold =
        governanceConfig?.pollutionThresholds?.hardContextTokensWarning ??
        DEFAULT_POLLUTION_THRESHOLDS.hardContextTokensWarning;
      if (pollutionAlert || effectiveCtxTokens >= Math.min(150_000, hardThreshold)) {
        try {
          saveAutoCheckpoint({
            ledger,
            gitLedger,
            cwd,
            conversationId,
            objective: typeof publicArgs.self_assessment === "string" ? publicArgs.self_assessment : "",
            dataDir: effectiveDataDir,
          });
        } catch {
        }
      }
    }

    const completedPriorAttempts = ledger.turnGateAttempts.filter((attempt) => attempt.verdict !== "UNKNOWN").length;
    const attemptInTurn = completedPriorAttempts + 1;

    appendAuditRecord(
      {
        ts: new Date().toISOString(),
        event: "gate_verify",
        eventType: "gate_verify",
        conversationId,
        turnStartStepIndex: ledger.turnStartStepIndex,
        attemptInTurn,
        sessionRole: ledger.sessionRole,
        schemaRegister,
        verdict: decision.verdict,
        riskTier: decision.risk.tier,
        riskReasons: decision.risk.reasons,
        auditVerdict: decision.auditVerdict,
        preflight: { ...decision.preflight, mode: decision.preflightMode ?? "none" },
        blockedRules: decision.blockedRules,
        warnedRules: decision.warnedRules,
        metrics: {
          ...decision.metrics,
          inputTokens: ledger.latestTokens.inputTokens,
          cacheReadTokens: ledger.latestTokens.cacheReadTokens,
          outputTokens: ledger.latestTokens.outputTokens,
          writtenCount: ledger.turnWrittenFiles.size,
          codeWrittenCount: ledger.turnCodeWrittenFiles.size,
          readCount: ledger.sessionReadFiles.size,
          verificationExecCount: ledger.turnExecutions.filter((exec) => exec.kind === "verification").length,
          ledgerScanMs,
          gitScanMs,
        },
      },
      dataDir,
    );

    // Emit ham_outcome reward record for contextual bandit calibration when this turn had a ham plan.
    try {
      const turnPlan = readPlan(effectiveDataDir, conversationKey, ledger.turnStartStepIndex);
      if (turnPlan) {
        const startedMs = turnPlan.plannedAt ? Date.parse(turnPlan.plannedAt) : NaN;
        const durationMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
        const totalTokens = computeEffectiveContextTokens(ledger.latestTokens) ?? 0;
        const passed = PASSING_VERDICTS.has(decision.verdict);
        const rejectCount = ledger.turnGateAttempts.filter((a) => a.verdict === "REJECT").length + (passed ? 0 : 1);
        const reward = computeOutcomeReward({
          passed,
          durationMs,
          totalTokens,
          conflictCount: 0,
          retryCount: Math.max(0, attemptInTurn - 1),
          rejectCount,
        });
        appendAuditRecord(
          {
            ts: new Date().toISOString(),
            event: "ham_outcome",
            eventType: "ham_outcome",
            source: "verify_completion",
            conversationId,
            planId: turnPlan.planId,
            tier: turnPlan.tier,
            arm: turnPlan.bandit?.arm ?? "default",
            context: turnPlan.bandit?.context ?? extractTierContext(turnPlan.quark, turnPlan.observed, turnPlan.metrics),
            passed,
            durationMs,
            totalTokens,
            conflictCount: 0,
            retryCount: Math.max(0, attemptInTurn - 1),
            rejectCount,
            reward,
          },
          dataDir,
        );
      }
    } catch {
    }

    return {
      content: [{ type: "text", text: decision.receiptText }],
      isError: false,
    };
  }

  function handleManageHandoff(rawArgs) {
    const safeArgs = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    const { publicArgs, conversationId, transcriptPath, cwd } = extractSession(safeArgs);

    const validationErrors = validateHandoffArgs(publicArgs);
    if (validationErrors.length > 0) {
      return {
        content: [{ type: "text", text: buildHandoffErrorText(validationErrors) }],
        isError: false,
      };
    }

    if (!cwd) {
      return {
        content: [
          {
            type: "text",
            text: buildHandoffErrorText([
              "세션 작업 경로 정보가 전달되지 않아 핸드오프를 처리할 수 없습니다. 전처리 훅 설정을 확인해 주세요.",
            ]),
          },
        ],
        isError: false,
      };
    }

    const effectiveCwd = cwd;
    const gitLedger = readGitLedger(effectiveCwd);

    if (publicArgs.action === "save") {
      const ledger = transcriptPath ? readFactLedger(transcriptPath, effectiveCwd, gitLedger.gitRoot || "") : null;
      const { snapshot, workspaceKey, prunedCount } = saveHandoffSnapshot({
        input: publicArgs,
        ledger,
        gitLedger,
        cwd: effectiveCwd,
        conversationId,
        dataDir,
        pinOwner: publicArgs.pin_owner,
      });

      appendAuditRecord(
        {
          ts: new Date().toISOString(),
          event: "handoff_save",
          eventType: "handoff_save",
          conversationId,
          workspaceKey,
          snapshotId: snapshot.snapshotId,
          unverifiedWarningCount: snapshot.unverifiedWarnings.length,
          prunedCount,
        },
        dataDir,
      );

      const lines = [
        "[핸드오프 저장 완료]",
        `현재 세션의 핵심 사실과 작업 공간 근거를 스냅샷 \`${snapshot.snapshotId}\` 으로 저장했습니다.`,
        `- 작업 공간 키: \`${workspaceKey}\``,
        `- 기준 브랜치/커밋: \`${snapshot.machineEvidence.gitBranch || "미확인"}\` / \`${snapshot.machineEvidence.gitHead || "없음"}\``,
        `- 저장된 항목: 사실 ${snapshot.verifiedFacts.length}건, 실패 접근 ${snapshot.failedApproaches.length}건, 남은 작업 ${snapshot.remainingTasks.length}건`,
      ];
      if (snapshot.unverifiedWarnings.length > 0) {
        lines.push("주의(미확인 주장 감지):");
        for (const warn of snapshot.unverifiedWarnings) {
          lines.push(`- ${warn}`);
        }
      }
      lines.push("새 세션에서 `/hstack-handoff load` 를 실행하면 저장된 인수인계서를 바로 복원할 수 있습니다.");

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        isError: false,
      };
    }

    if (publicArgs.action === "load") {
      const loaded = loadHandoffSnapshot({
        snapshotId: publicArgs.snapshot_id ?? "",
        cwd: effectiveCwd,
        gitLedger,
        dataDir,
      });

      appendAuditRecord(
        {
          ts: new Date().toISOString(),
          event: "handoff_load",
          eventType: "handoff_load",
          conversationId,
          workspaceKey: loaded.workspaceKey,
          snapshotId: loaded.ok ? loaded.snapshot.snapshotId : publicArgs.snapshot_id ?? "",
          found: loaded.ok,
          treeChanged: Boolean(loaded.treeChanged),
        },
        dataDir,
      );

      if (!loaded.ok) {
        return {
          content: [{ type: "text", text: `[핸드오프 불러오기 실패]\n${loaded.error}` }],
          isError: false,
        };
      }

      return {
        content: [{ type: "text", text: loaded.formattedText }],
        isError: false,
      };
    }

    const workspaceKeyForPins = computeWorkspaceKey(effectiveCwd, gitLedger.gitRoot);
    let pinText;
    switch (publicArgs.action) {
      case "pin": {
        const changed = pinSnapshot(workspaceKeyForPins, publicArgs.snapshot_id, publicArgs.pin_owner, dataDir);
        pinText = changed ? "스냅샷 보존을 지정했습니다." : "이미 보존 중이거나 스냅샷이 없습니다.";
        break;
      }
      case "unpin": {
        const changed = unpinSnapshot(workspaceKeyForPins, publicArgs.snapshot_id, publicArgs.pin_owner, dataDir);
        pinText = changed ? "이 소유자의 스냅샷 보존을 해제했습니다." : "이 소유자의 보존 지정이 없습니다.";
        break;
      }
      case "list_pinned": {
        const roots = listPinnedSnapshots(workspaceKeyForPins, dataDir);
        pinText = [
          `[핸드오프 보존 목록] (작업 공간: \`${workspaceKeyForPins}\`, ${roots.length}건)`,
          ...roots.map(({ snapshotId, pinOwners }) => `- \`${snapshotId}\`: ${pinOwners.map((owner) => `\`${owner}\``).join(", ")}`),
        ].join("\n");
        break;
      }
      case "clear": {
        const { clearedCount } = clearHandoffSnapshots({ cwd: effectiveCwd, gitLedger, dataDir });
        pinText = `보존 지정이 없는 스냅샷 ${clearedCount}건을 삭제했습니다.`;
        break;
      }
      default:
        break;
    }
    if (pinText !== undefined) {
      return { content: [{ type: "text", text: pinText }], isError: false };
    }

    const { workspaceKey, items } = listHandoffSnapshots({
      cwd: effectiveCwd,
      gitLedger,
      dataDir,
    });
    if (items.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `[핸드오프 스냅샷 목록]\n현재 작업 공간(\`${workspaceKey}\`)에 저장된 스냅샷이 없습니다.`,
          },
        ],
        isError: false,
      };
    }

    const lines = [
      `[핸드오프 스냅샷 목록] (작업 공간: \`${workspaceKey}\`, 최근 ${items.length}건)`,
      ...items.map((item) => `- \`${item.snapshotId}\` (${item.savedAt}) — ${item.objective || "목표 미기재"}`),
    ];
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      isError: false,
    };
  }

  return function handleMessage(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return makeRpcError(null, -32600, "Invalid Request");
    }

    const { id, method, params } = message;
    const isNotification = id === undefined;

    if (typeof method !== "string" || method.length === 0) {
      return isNotification ? null : makeRpcError(id, -32600, "Invalid Request");
    }

    if (method === "notifications/initialized" || isNotification) {
      return null;
    }

    if (method === "initialize") {
      // MCP: echo a version the server supports, otherwise answer with the latest one it supports.
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
      return makeRpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === "ping") {
      return makeRpcResult(id, {});
    }

    if (method === "tools/list") {
      return makeRpcResult(id, { tools });
    }

    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      let args = params?.arguments;
      if (claude && tools.some(tool => tool.name === toolName)) {
        const { _hstackContext, ...publicArgs } = args ?? {};
        const session = consumeMcpContext(toolName, _hstackContext, dataDir);
        if (!session) {
          return makeRpcResult(id, { isError: true, content: [{ type: "text", text: session === false
            ? "Claude 세션 정보가 만료되었습니다. 발급 뒤 30분 안에 쓰이지 않았습니다. 같은 도구를 다시 호출해 주세요."
            : "Claude 세션을 확인할 수 없습니다. 전처리 훅 설정을 확인한 뒤 다시 호출해 주세요." }] });
        }
        // Only the redeemed session reaches the legacy handlers, never a caller-supplied _session.
        args = { ...publicArgs, _session: session };
      }
      if (toolName === "ham_plan") {
        const { _session, toolSummary: _ignored, ...publicArgs } = args && typeof args === "object" && !Array.isArray(args) ? args : {};
        const session = _session && typeof _session === "object" && !Array.isArray(_session) ? _session : null;
        return runHamPlan({ args: publicArgs, session, dataDir, host: detectHost() })
          .then((text) => makeRpcResult(id, { content: [{ type: "text", text }], isError: false }))
          .catch((err) => {
            process.stderr.write(`[hstack-gate] ham_plan error: ${err?.message ?? String(err)}\n`);
            return makeRpcResult(id, { content: [{ type: "text", text: "HAM-PLAN v1 error=ERR_HAM_INTERNAL\n- 계획 처리 중 내부 오류가 났습니다." }], isError: false });
          });
      }

      if (toolName === "verify_completion") {
        try {
          const result = handleVerifyCompletion(args);
          // Only the Tier 3 receipt path is asynchronous. Never turn its gate error into a passing skip.
          if (result instanceof Promise) return result.then(value => makeRpcResult(id, value)).catch(err => {
            process.stderr.write(`[hstack-gate] run receipt error: ${err?.message ?? String(err)}\n`);
            return makeRpcResult(id, { content: [{ type: "text", text: "HSTACK-RECEIPT v1 RECEIPT_ERROR -\n[검증 반려]\nRun 영수증을 확인할 수 없습니다." }], isError: false });
          });
          return makeRpcResult(id, result);
        } catch (err) {
          const errorMessage = err?.message ?? String(err);
          process.stderr.write(`[hstack-gate] verify_completion error: ${errorMessage}\n`);
          const fallback = decideGate({}, { sessionMissing: true, register: schemaRegister });
          appendAuditRecord(
            {
              ts: new Date().toISOString(),
              event: "gate_verify",
              eventType: "gate_verify",
              conversationId: "",
              turnStartStepIndex: 0,
              attemptInTurn: 1,
              schemaRegister,
              verdict: "SKIPPED_NO_SESSION",
              blockedRules: fallback.blockedRules,
              warnedRules: fallback.warnedRules,
              error: errorMessage,
            },
            dataDir,
          );
          return makeRpcResult(id, {
            content: [{ type: "text", text: fallback.receiptText }],
            isError: false,
          });
        }
      }

      if (toolName === "manage_handoff") {
        try {
          return makeRpcResult(id, handleManageHandoff(args));
        } catch (err) {
          const errorMessage = err?.message ?? String(err);
          process.stderr.write(`[hstack-gate] manage_handoff error: ${errorMessage}\n`);
          return makeRpcResult(id, {
            content: [
              {
                type: "text",
                text: "[핸드오프 처리 오류]\n스냅샷 처리 중 내부 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.",
              },
            ],
            isError: false,
          });
        }
      }

      return makeRpcError(id, -32602, `Unknown tool: ${toolName}`);
    }

    return makeRpcError(id, -32601, `Method not found: ${method}`);
  };
}

export function startMcpStdioServer(options = {}) {
  const handleMessage = createMcpServerHandler(options);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let pending = Promise.resolve();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      pending = pending.then(() => process.stdout.write(`${JSON.stringify(makeRpcError(null, -32700, "Parse error"))}\n`));
      return;
    }
    // Graph tools read the WAL asynchronously; the chain keeps responses in request order.
    const response = handleMessage(parsed);
    pending = pending.then(() => response).then((value) => {
      if (value !== null) {
        process.stdout.write(`${JSON.stringify(value)}\n`);
      }
    });
  });

  rl.on("error", (err) => {
    process.stderr.write(`[hstack-gate] stdin error: ${err?.message ?? String(err)}\n`);
  });
}

if (isDirectExecution(import.meta.url)) {
  startMcpStdioServer();
}
