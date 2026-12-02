// 계층 3 MCP 서버: verify_completion, manage_handoff (stdio JSON-RPC 2.0 + 핸들러 직접 테스트 지원)
import { createInterface } from "node:readline";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir, isSymlink, safeParseJson } from "../core/io.mjs";
import { consumeMcpContext, HOSTS, translateHostToolNames } from "../host/host.mjs";
import { DEFAULT_CONFIG } from "../governance/constants.mjs";
import {
  detectTestInfrastructure, loadProjectConfig, readGitLedger, readTurnLedger,
} from "../governance/fact-ledger.mjs";
import {
  clearHandoffSnapshots, listHandoffSnapshots, loadHandoffSnapshot,
  saveHandoffSnapshot, setHandoffPin,
} from "../governance/handoff-store.mjs";
import { decideVerificationGate } from "../governance/decide-gate.mjs";
import { computeWorktreeFingerprint, readVerifyTree, writeTreeReceiptForOid } from "../governance/tree-receipt.mjs";
const SERVER_INFO = { name: "hstack-gate", version: "2.0.0" };
const TOOLS = [
  {
    name: "verify_completion",
    description: "수정한 파일, 읽은 파일, 실행한 검증 명령을 실제 작업 기록과 대조해 완료 보고 정확성을 확인한다.",
    inputSchema: {
      type: "object",
      required: ["modified_files", "inspected_files", "verification_runs", "unverified_scope", "self_assessment"],
      properties: {
        modified_files: { type: "array", items: { type: "string" } },
        inspected_files: { type: "array", items: { type: "string" } },
        verification_runs: { type: "array", items: { type: "object", required: ["command", "outcome"], properties: { command: { type: "string" }, outcome: { type: "string", enum: ["pass", "fail", "not_applicable"] }, reason_if_na: { type: "string" } } } },
        unverified_scope: { type: "array", items: { type: "string" } },
        self_assessment: { type: "string" },
        _hstack_context_token: { type: "string" },
      },
    },
  },
  {
    name: "manage_handoff",
    description: "검증된 팩트와 남은 작업을 기계 증거와 결합해 저장·조회·불러오기·보존·정리한다.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["save", "load", "list", "pin", "unpin", "list_pinned", "clear"] },
        snapshot_id: { type: "string" }, objective: { type: "string" }, pin_owner: { type: "string" },
        verified_facts: { type: "array", items: { type: "string" } },
        remaining_tasks: { type: "array", items: { type: "string" } },
        failed_approaches: { type: "array", items: { type: "string" } },
        open_risks: { type: "array", items: { type: "string" } },
        _hstack_context_token: { type: "string" },
      },
    },
  },
];
function resolveCallContext(toolName, args, defaults = {}) {
  const dataDir = defaults.dataDir ?? defaultDataDir(), handoffDataDir = defaults.dataDir ?? null;
  const isClaudeEnv = !defaults.cliMode && (defaults.host === HOSTS.CLAUDE || process.env.HSTACK_HOST === HOSTS.CLAUDE || Boolean(process.env.CLAUDE_PLUGIN_ROOT));
  const token = args?._hstack_context_token;
  if (typeof token === "string" && token) {
    const consumed = consumeMcpContext(toolName, token, dataDir);
    if (consumed === false) return { error: "만료된 MCP 컨텍스트 토큰입니다. 도구를 다시 호출해 새 토큰을 발급받으세요." };
    if (consumed === null) return { error: "유효하지 않은 MCP 컨텍스트 토큰입니다." };
    return { ...consumed, host: HOSTS.CLAUDE, dataDir, handoffDataDir };
  }
  if (isClaudeEnv) return { error: "Claude 호스트에서는 PreToolUse 훅이 발급한 1회용 _hstack_context_token이 필수입니다." };
  const sess = args?._session && typeof args._session === "object" ? args._session : {};
  const sessCwd = typeof sess.cwd === "string" && isAbsolute(sess.cwd) && !isSymlink(sess.cwd) ? sess.cwd : undefined;
  const sessTp = typeof sess.transcriptPath === "string" && isAbsolute(sess.transcriptPath) && !isSymlink(sess.transcriptPath) ? sess.transcriptPath : undefined;
  return {
    conversationId: String(sess.conversationId ?? defaults.conversationId ?? process.env.HSTACK_CONVERSATION_ID ?? ""),
    cwd: String(sessCwd ?? defaults.cwd ?? process.env.HSTACK_CWD ?? process.cwd()),
    transcriptPath: String(sessTp ?? defaults.transcriptPath ?? process.env.HSTACK_TRANSCRIPT_PATH ?? ""),
    host: defaults.host ?? HOSTS.ANTIGRAVITY, dataDir, handoffDataDir,
  };
}
export function createMcpServerHandler(defaults = {}) {
  const textResult = (text, isError = false, host = HOSTS.ANTIGRAVITY) => ({
    content: [{ type: "text", text: translateHostToolNames(String(text), host) }],
    ...(isError ? { isError: true } : {}),
  });
  function callTool(name, args = {}) {
    const ctx = resolveCallContext(name, args, defaults);
    if (ctx.error) return textResult(`[MCP 컨텍스트 거부] ${ctx.error}`, true, defaults.host ?? HOSTS.ANTIGRAVITY);
    if (name === "verify_completion") {
      const cfg = { ...DEFAULT_CONFIG, ...loadProjectConfig(ctx.cwd) };
      const gitLedger = readGitLedger(ctx.cwd);
      const ledger = ctx.transcriptPath ? readTurnLedger(ctx.transcriptPath, ctx.cwd) : null;
      const testInfra = detectTestInfrastructure(ctx.cwd);
      const decision = decideVerificationGate({ claim: args, ledger, gitLedger, config: cfg, testInfra });
      let finalDecision = decision;
      if (decision.passed) {
        const verifyKey = ledger?.lastVerifyKey ?? null;
        const rec = (ctx.conversationId && verifyKey)
          ? readVerifyTree(ctx.conversationId, verifyKey, ctx.dataDir)
          : { found: false, tree: null };
        if (rec.found && rec.tree !== null) {
          const currentTree = computeWorktreeFingerprint(ctx.cwd, ctx.dataDir, { ephemeral: true });
          if (currentTree && rec.tree === currentTree) {
            try {
              writeTreeReceiptForOid(currentTree, ctx.dataDir, { conversationId: ctx.conversationId, tier: decision.tier, host: ctx.host });
            } catch {}
          } else if (currentTree && rec.tree !== currentTree) {
            const violations = [
              ...decision.violations,
              { rule: "R6", message: "마지막 검증 뒤 작업 트리가 바뀌었다. 검증이 추적 파일을 고쳤거나 검증 뒤 수정했다. 다시 실행하라" },
            ];
            finalDecision = {
              ...decision,
              passed: false,
              violations,
              receiptText: `[완료 검증 반려] 위반 ${violations.length}건:\n${violations.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}`,
            };
          }
        }
      }
      return textResult(`${finalDecision.receiptText}\n${JSON.stringify({ passed: finalDecision.passed, tier: finalDecision.tier, violations: finalDecision.violations })}`, !finalDecision.passed, ctx.host);
    }
    if (name === "manage_handoff") {
      const action = String(args.action ?? "");
      const gitLedger = readGitLedger(ctx.cwd);
      const ledger = ctx.transcriptPath ? readTurnLedger(ctx.transcriptPath, ctx.cwd) : null;
      if (action === "save") {
        const saved = saveHandoffSnapshot({
          cwd: ctx.cwd, gitRoot: gitLedger.gitRoot, gitLedger, ledger,
          objective: args.objective, verifiedFacts: args.verified_facts, remainingTasks: args.remaining_tasks,
          failedApproaches: args.failed_approaches, openRisks: args.open_risks, pinOwner: args.pin_owner, host: ctx.host, dataDir: ctx.handoffDataDir,
        });
        if (!saved.ok) return textResult(`[핸드오프 저장 실패] ${saved.error}`, true, ctx.host);
        return textResult(`${saved.message}\n${JSON.stringify({ ok: true, snapshotId: saved.snapshotId })}`, false, ctx.host);
      }
      if (action === "load") {
        const loaded = loadHandoffSnapshot({ cwd: ctx.cwd, gitRoot: gitLedger.gitRoot, snapshotId: args.snapshot_id, gitLedger, dataDir: ctx.handoffDataDir });
        if (!loaded.ok) return textResult(`[핸드오프 불러오기 실패] ${loaded.error}`, true, ctx.host);
        return textResult(loaded.formattedText, false, ctx.host);
      }
      if (action === "list" || action === "list_pinned") {
        const res = listHandoffSnapshots({ cwd: ctx.cwd, gitRoot: gitLedger.gitRoot, dataDir: ctx.handoffDataDir, pinnedOnly: action === "list_pinned" });
        return textResult(JSON.stringify(res, null, 2), false, ctx.host);
      }
      if (action === "pin" || action === "unpin") {
        const res = setHandoffPin({ cwd: ctx.cwd, gitRoot: gitLedger.gitRoot, snapshotId: args.snapshot_id, pinned: action === "pin", pinOwner: args.pin_owner, dataDir: ctx.handoffDataDir });
        return textResult(JSON.stringify(res, null, 2), !res.ok, ctx.host);
      }
      if (action === "clear") {
        const res = clearHandoffSnapshots({ cwd: ctx.cwd, gitRoot: gitLedger.gitRoot, dataDir: ctx.handoffDataDir });
        return textResult(JSON.stringify(res, null, 2), false, ctx.host);
      }
      return textResult(`지원하지 않는 manage_handoff action: ${action}`, true, ctx.host);
    }
    return textResult(`알 수 없는 도구: ${name}`, true, ctx.host);
  }
  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;
    if (method === "notifications/initialized") return null;
    if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: SERVER_INFO } };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") {
      try {
        return { jsonrpc: "2.0", id, result: callTool(params?.name, params?.arguments ?? {}) };
      } catch (err) {
        return { jsonrpc: "2.0", id, result: textResult(`[MCP 내부 오류] ${String(err?.message ?? err).slice(0, 300)}`, true, defaults.host ?? HOSTS.ANTIGRAVITY) };
      }
    }
    return id !== undefined ? { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } } : null;
  }
  const callable = (msg) => handleMessage(msg);
  callable.handleMessage = handleMessage;
  callable.callTool = callTool;
  callable.tools = TOOLS;
  return callable;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] === "--cli" && process.argv[3] === "handoff") {
    const argv = process.argv.slice(4), action = argv[0] ?? "";
    const VALID = new Set(["save", "load", "list", "list_pinned", "pin", "unpin", "clear"]);
    if (!VALID.has(action)) { process.stderr.write(`지원하지 않는 handoff action: ${action}\n`); process.exit(1); }
    const args = { action, verified_facts: [], remaining_tasks: [], failed_approaches: [], open_risks: [] };
    let cwd = process.cwd(), dataDir = undefined;
    for (let i = 1; i < argv.length; i++) {
      const k = argv[i], v = argv[i + 1];
      if (v === undefined) { process.stderr.write(`옵션 값이 누락되었습니다: ${k}\n`); process.exit(1); }
      if (k === "--cwd") { cwd = v; i++; } else if (k === "--data-dir") { dataDir = v; i++; }
      else if (k === "--id") { args.snapshot_id = v; i++; } else if (k === "--objective") { args.objective = v; i++; }
      else if (k === "--fact") { args.verified_facts.push(v); i++; } else if (k === "--task") { args.remaining_tasks.push(v); i++; }
      else if (k === "--failed") { args.failed_approaches.push(v); i++; } else if (k === "--risk") { args.open_risks.push(v); i++; }
      else if (k === "--pin-owner") { args.pin_owner = v; i++; }
      else { process.stderr.write(`알 수 없는 옵션입니다: ${k}\n`); process.exit(1); }
    }
    if (isSymlink(cwd) || (dataDir && isSymlink(dataDir))) { process.stderr.write("심볼릭 링크 경로는 허용되지 않습니다.\n"); process.exit(1); }
    const res = createMcpServerHandler({ cwd, host: process.env.HSTACK_HOST || HOSTS.ANTIGRAVITY, cliMode: true, ...(dataDir ? { dataDir } : {}) }).callTool("manage_handoff", args);
    process.stdout.write((res?.content?.[0]?.text ?? "") + "\n");
    process.exit(res?.isError ? 1 : 0);
  }
  const handler = createMcpServerHandler({ ...(process.env.HSTACK_HOST === HOSTS.CLAUDE ? { host: HOSTS.CLAUDE } : {}) });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const req = safeParseJson(line, null);
    if (!req) return;
    try {
      const res = handler.handleMessage(req);
      if (res) process.stdout.write(JSON.stringify(res) + "\n");
    } catch (err) {
      if (req?.id !== undefined) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0", id: req.id,
          error: { code: -32603, message: String(err?.message ?? err).slice(0, 300) },
        }) + "\n");
      }
    }
  });
}
