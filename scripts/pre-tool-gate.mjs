// 계층 3 훅: PreToolUse 게이트 (1회용 MCP 컨텍스트 주입, 기준선/검증 트리 기록, 파괴적 편집 서킷브레이커, 선제 핸드오프)
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir, normalizeRelPath, openNoFollowRead, resolveGitRootFast, resolvePathRealOrMissing, runHookCli } from "./core/io.mjs";
import {
  extractFilePathsFromToolArgs, extractWriteOperations, formatPreToolResponse, HOSTS, issueMcpContext,
  normalizeHookInput, resolveToolArgBaseDir, shortMcpToolName,
} from "./host/host.mjs";
import { ALL_HSTACK_MCP_TOOLS, isExemptDocOrAssetPath, RUN_CHECKS_TOOL_NAMES, SHELL_TOOL_NAMES, WRITE_TOOL_NAMES } from "./governance/constants.mjs";
import { classifyCommand, isStrictlyReadOnlyShell, loadProjectConfig, readTurnLedger, splitShellSegments, tokenizeShellSegment } from "./governance/fact-ledger.mjs";
import { detectDestructiveEdit, isSensitivePath } from "./governance/decide-gate.mjs";
import { saveHandoffSnapshot, updateSessionState } from "./governance/handoff-store.mjs";
import {
  computeWorktreeFingerprint, ensureTurnBaseline, filterGitIgnoredFiles, recordIgnoredWriteBaseline, recordVerifyTree,
  resolveGitPathsAndHead, resolveGitTopFast,
} from "./governance/tree-receipt.mjs";
import { hashFileSha256, isAuditOrBugHuntPrompt, isTestFilePath, loadTreeSeal } from "./loop2/scope.mjs";

const AUTO_HANDOFF_TOKENS = 150_000;
const RELAY_TOKENS = 380_000;
const VIRTUAL_FS_RE = /^\/(?:dev|proc|sys)(?:\/|$)/;

function nearestDir(p, fallback = null) {
  let cur = resolve(p);
  for (let i = 0; i < 64; i++) {
    try { if (existsSync(cur)) { const r = realpathSync(cur); return statSync(r).isDirectory() ? r : dirname(r); } } catch {}
    const par = dirname(cur);
    if (par === cur) break;
    cur = par;
  }
  return fallback ? resolve(fallback) : null;
}
function gitDirCand(raw, base) {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (!t || VIRTUAL_FS_RE.test(t)) return null;
  const ex = nearestDir(resolve(base, t));
  if (!ex) return null;
  if (basename(ex) === ".git") { const p = dirname(ex); return resolveGitRootFast(p) || p; }
  return resolveGitRootFast(ex) || null;
}
const isRelCand = (tok, base) => Boolean(tok && !tok.startsWith("-") && !tok.includes("://") && tok.includes("/") && (tok.startsWith("./") || tok.startsWith("../") || existsSync(resolve(base, tok)) || existsSync(dirname(resolve(base, tok)))));

function walkShellSegments(cmd, initBase, onSeg) {
  let curBase = resolve(initBase);
  const stack = [];
  for (const rawSeg of splitShellSegments(String(cmd ?? ""))) {
    const opens = (/^\(+/.exec(rawSeg)?.[0] ?? "").length, closes = (/\)+$/.exec(rawSeg)?.[0] ?? "").length;
    for (let i = 0; i < opens; i++) stack.push(curBase);
    const tokens = tokenizeShellSegment(rawSeg.replace(/^\(+/, "").replace(/\)+$/, "").trim());
    if (tokens.length) {
      let idx = 0; const env = [];
      while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) { const eq = tokens[idx].indexOf("="); env.push([tokens[idx].slice(0, eq), tokens[idx].slice(eq + 1)]); idx++; }
      let cdNext = null;
      if (tokens[idx] === "cd" && tokens[idx + 1]) {
        const next = resolve(curBase, tokens[idx + 1]);
        try { if (existsSync(next) && statSync(next).isDirectory()) { cdNext = next; curBase = next; } } catch {}
      }
      onSeg({ tokens, idx, env, curBase, isCd: tokens[idx] === "cd", cdNext });
    }
    for (let i = 0; i < closes; i++) if (stack.length) curBase = stack.pop();
  }
}
function shellDirs(cmd, baseCwd) {
  const dirs = new Set(), gitDirs = new Set();
  walkShellSegments(cmd, baseCwd, ({ tokens, idx, env, curBase, isCd, cdNext }) => {
    const add = (p, g = false) => { const r = gitDirCand(p, curBase); if (r) { dirs.add(r); if (g) gitDirs.add(r); } };
    for (const [k, v] of env) { if (k === "GIT_WORK_TREE" || k === "GIT_DIR") add(v, true); else if ((v.startsWith("/") && !v.startsWith("//")) || isRelCand(v, curBase)) add(v); }
    if (isCd) { if (cdNext) dirs.add(cdNext); return; }
    if (idx >= tokens.length) return;
    const isGit = tokens[idx] === "git" || tokens[idx].endsWith("/git");
    for (let i = idx; i < tokens.length; i++) {
      const t = tokens[i];
      if (i > idx && isGit) {
        if ((t === "-C" || t === "--git-dir" || t === "--work-tree") && tokens[i + 1]) { add(tokens[++i], true); continue; }
        if (t.startsWith("-C") && t.length > 2) { add(t.slice(2), true); continue; }
        if (t.startsWith("--git-dir=")) { add(t.slice(10), true); continue; }
        if (t.startsWith("--work-tree=")) { add(t.slice(12), true); continue; }
      }
      const rm = /^(?:\d*>>?|<|&>>?)(.+)$/.exec(t), pt = rm ? rm[1] : t;
      if (i === idx && !rm) continue;
      if ((pt.startsWith("/") && !pt.startsWith("//")) || isRelCand(pt, curBase)) add(pt);
      else if (t.startsWith("-") && t.includes("=")) { const v = t.slice(t.indexOf("=") + 1); if ((v.startsWith("/") && !v.startsWith("//")) || isRelCand(v, curBase)) add(v); }
    }
  });
  return { dirs: [...dirs], gitDirs: [...gitDirs] };
}
function firstCdCwd(baseCwd, cmd) {
  const toks = tokenizeShellSegment((splitShellSegments(String(cmd ?? ""))[0] ?? "").replace(/^\(+/, "").replace(/\)+$/, "").trim());
  if (toks[0] !== "cd" || !toks[1]) return baseCwd;
  const t = resolve(baseCwd, toks[1]);
  try { return existsSync(t) && statSync(t).isDirectory() ? t : baseCwd; } catch { return baseCwd; }
}
function resolveShellCwds(toolName, args, baseCwd) {
  const argBase = resolveToolArgBaseDir(args, baseCwd) || resolve(baseCwd);
  const items = RUN_CHECKS_TOOL_NAMES.has(toolName) && Array.isArray(args?.commands)
    ? args.commands.map((c) => ({ cmd: String(c?.command ?? ""), base: typeof c?.cwd === "string" && c.cwd.trim() ? resolve(argBase, c.cwd.trim()) : argBase }))
    : [{ cmd: String(args?.CommandLine ?? args?.command ?? ""), base: argBase }];
  const bSet = new Set(), vSet = new Set();
  for (const { cmd, base } of items) {
    const ro = isStrictlyReadOnlyShell(cmd), eff = firstCdCwd(base, cmd);
    bSet.add(ro ? base : eff);
    const extra = ro ? { dirs: [], gitDirs: [] } : shellDirs(cmd, base);
    for (const d of extra.dirs) bSet.add(d);
    if (classifyCommand(cmd) === "verification") { vSet.add(eff); for (const d of extra.gitDirs) vSet.add(d); }
  }
  if (!bSet.size) bSet.add(argBase);
  return { baselineCwds: [...bSet], verifyCwds: [...vSet], isVerifyCall: vSet.size > 0, items };
}
function recordIgnoredBatch(baselineKey, byRepo, dataDir) {
  const entries = [];
  for (const [gitRoot, map] of byRepo.entries()) {
    for (const rel of filterGitIgnoredFiles(gitRoot, [...map.keys()])) { const e = map.get(rel); if (e) entries.push(e); }
  }
  if (entries.length) recordIgnoredWriteBaseline(baselineKey, entries, dataDir);
}
export function handlePreToolGate(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host), dataDir = opts.dataDir ?? defaultDataDir();
  const toolName = input.toolName, rawName = input.rawToolName;
  if (ALL_HSTACK_MCP_TOOLS.has(toolName) || ALL_HSTACK_MCP_TOOLS.has(rawName)) {
    if (input.host === HOSTS.CLAUDE && input.conversationId && input.transcriptPath) {
      const token = issueMcpContext(shortMcpToolName(rawName || toolName), { conversationId: input.conversationId, cwd: resolve(input.cwd), transcriptPath: resolve(input.transcriptPath) }, dataDir);
      return formatPreToolResponse({ decision: "allow", updatedInput: { ...(input.toolArgs ?? {}), _hstack_context_token: token } }, input.host);
    }
    const spoofed = Boolean(input.toolArgs && Object.hasOwn(input.toolArgs, "_session"));
    const sess = (input.conversationId || input.transcriptPath || input.baselineKey || spoofed)
      ? { conversationId: input.conversationId, baselineKey: input.baselineKey, cwd: resolve(input.cwd), transcriptPath: input.transcriptPath ? resolve(input.transcriptPath) : "" } : null;
    const rawOuter = input.raw?.toolCall?.args ?? input.raw?.toolArgs ?? input.raw?.tool_input ?? {};
    const argsKey = (rawOuter && typeof rawOuter === "object" && Object.hasOwn(rawOuter, "arguments") && !Object.hasOwn(rawOuter, "Arguments")) ? "arguments" : "Arguments";
    const overwrite = sess ? (input.isLazyMcpWrapper ? { [argsKey]: { ...(input.toolArgs ?? {}), _session: sess } } : { _session: sess }) : undefined;
    return formatPreToolResponse({ decision: "auto_approve", overwrite }, input.host);
  }
  const isShell = SHELL_TOOL_NAMES.has(toolName) || SHELL_TOOL_NAMES.has(rawName);
  const isWrite = WRITE_TOOL_NAMES.has(toolName) || WRITE_TOOL_NAMES.has(rawName);
  const isDryRun = isWrite && input.toolArgs?.dryRun === true;
  const shell = isShell ? resolveShellCwds(toolName, input.toolArgs, input.cwd) : null;
  const bSet = new Set(shell ? shell.baselineCwds : [input.cwd]);
  if (isWrite && !isDryRun) {
    const ab = resolveToolArgBaseDir(input.toolArgs, input.cwd);
    if (ab) bSet.add(nearestDir(ab, input.cwd));
    for (const p of extractFilePathsFromToolArgs(toolName, input.toolArgs, input.cwd)) bSet.add(nearestDir(p, ab || input.cwd));
  }
  if (input.baselineKey) {
    for (const dir of [...new Set([...bSet].map((d) => resolveGitTopFast(d) || resolve(d)))]) ensureTurnBaseline(input.baselineKey, dir, dataDir);
  }
  if (isShell && input.baselineKey) {
    const byRepo = new Map();
    for (const { cmd, base } of shell.items) {
      if (isStrictlyReadOnlyShell(cmd)) continue;
      walkShellSegments(cmd, base, ({ tokens, idx, curBase, isCd }) => {
        if (isCd || idx >= tokens.length) return;
        for (let i = idx; i < tokens.length; i++) {
          const t = tokens[i], rm = /^(?:\d*>>?|<|&>>?)(.+)$/.exec(t);
          let c = rm ? rm[1] : (i > idx && !t.startsWith("-") ? t : "");
          if (!c && /^(?:\d*>>?|&>>?)$/.test(t) && tokens[i + 1]) c = tokens[++i];
          if (!c || c.startsWith("/dev/") || c.includes("://")) continue;
          const res = resolvePathRealOrMissing(resolve(curBase, c), 64);
          if (res.unresolvable || !res.realAbs) continue;
          const gr = resolveGitRootFast(nearestDir(res.realAbs, curBase));
          if (!gr) continue;
          const rel = normalizeRelPath(res.realAbs, gr);
          if (!rel || rel.startsWith("../") || isExemptDocOrAssetPath(rel)) continue;
          if (!byRepo.has(gr)) byRepo.set(gr, new Map());
          if (!byRepo.get(gr).has(rel)) byRepo.get(gr).set(rel, { absPath: res.realAbs, gitTop: gr, relPath: rel });
        }
      });
    }
    recordIgnoredBatch(input.baselineKey, byRepo, dataDir);
  }
  if (isShell && input.conversationId && shell.isVerifyCall) {
    const itemKey = input.host === HOSTS.CLAUDE ? input.toolUseId : (input.stepIdx !== undefined ? String(input.stepIdx) : "");
    if (itemKey) {
      const scopeKey = input.baselineKey || input.conversationId;
      for (const dir of (shell.verifyCwds.length ? shell.verifyCwds : [input.cwd])) {
        try {
          const meta = resolveGitPathsAndHead(dir);
          const tree = computeWorktreeFingerprint(dir, dataDir, meta ? { scopeKey, gitPaths: meta } : { scopeKey });
          recordVerifyTree(input.conversationId, itemKey, tree, dataDir, dir, { gitTop: meta?.top ?? null });
        } catch {}
      }
    }
  }
  if (isWrite && !isDryRun) {
    const effBase = resolveToolArgBaseDir(input.toolArgs, input.cwd) || resolve(input.cwd);
    const defGit = resolveGitRootFast(effBase) || resolveGitRootFast(input.cwd) || effBase;
    const fileCache = new Map(), cfgCache = new Map();
    const readCur = (abs) => { if (!fileCache.has(abs)) { let s = ""; try { s = openNoFollowRead(abs, 512 * 1024) ?? ""; } catch {} fileCache.set(abs, s); } return fileCache.get(abs); };
    const getCfg = (d) => { const k = resolve(d || input.cwd); if (!cfgCache.has(k)) cfgCache.set(k, loadProjectConfig(k)); return cfgCache.get(k); };
    const edits = extractWriteOperations(toolName, input.toolArgs, input.cwd).map((op) => {
      const abs = resolve(effBase, op.path), res = resolvePathRealOrMissing(abs, 64);
      if (res.unresolvable || !res.realAbs) return { path: normalizeRelPath(abs, defGit), rawPath: normalizeRelPath(abs, defGit), gitRoot: defGit, unresolvable: true };
      const gr = resolveGitRootFast(nearestDir(res.realAbs, effBase)) || defGit;
      const cur = op.kind === "overwrite" || op.kind === "append" ? readCur(res.realAbs) : null;
      return { path: normalizeRelPath(res.realAbs, gr), rawPath: normalizeRelPath(abs, defGit), realAbs: res.realAbs, gitRoot: gr, target: cur !== null ? cur : op.target, replacement: op.kind === "append" ? cur + op.replacement : op.replacement, unresolvable: false };
    });
    for (const e of edits) if (e.unresolvable) return formatPreToolResponse({ decision: "deny", reason: `[서킷브레이커 차단] 쓰기 대상 심볼릭 링크(${e.rawPath || e.path})의 실제 경로를 확인할 수 없어 편집을 차단했다.` }, input.host);
    const nonExempt = edits.filter((e) => !isExemptDocOrAssetPath(e.path));
    const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd, { dataDir }) : null;
    if (ledger?.available && isAuditOrBugHuntPrompt(ledger.lastUserPrompt) && (ledger.failedVerifyCommands?.length ?? 0) === 0) {
      const sealCache = new Map();
      const getSeal = (gr) => { if (!sealCache.has(gr)) sealCache.set(gr, loadTreeSeal(gr)); return sealCache.get(gr); };
      for (const e of nonExempt) {
        if (!e.path || !e.realAbs || !e.gitRoot || isTestFilePath(e.path) || e.path === ".hstack/seal.json") continue;
        const seal = getSeal(e.gitRoot);
        const sealedHash = seal?.exists ? seal.files?.[e.path] : null;
        if (sealedHash && hashFileSha256(e.realAbs) === sealedHash) {
          return formatPreToolResponse({
            decision: "deny",
            reason: `[봉인 코드 무증거 수정 차단] ${e.path} 파일은 검증 봉인(.hstack/seal.json)과 해시가 일치하는 기검증 모듈이다. 개방형 코드 점검에서 추측이나 방어 코드 덧대기만으로 봉인된 프로덕션 코드를 수정할 수 없다. 실제 버그가 있다면 먼저 테스트 파일(test/*.test.mjs)에 재현 케이스를 작성하고 검증 명령을 실행해 실제 실패(Red)를 기계적으로 증명하라. 재현 실패가 없으면 프로덕션 코드를 건드리지 말고 "봉인 일치 및 재현 가능한 실질 결함 0건(고칠 것 없음)"으로 종결하라.`,
          }, input.host);
        }
      }
    }
    const verdict = ledger?.preflightVerdict, exhausted = Boolean(ledger?.preflightExhausted);
    const approved = !exhausted && (verdict === "pass" || verdict === "conditional");
    const hint = input.host === HOSTS.CLAUDE ? "`Agent`(`ham-challenger`)" : "`invoke_subagent`(`TypeName: \"research\"`, 프롬프트에 `agents/ham-challenger.md` 포인터 명시)";
    if (verdict === "reject" && !exhausted && nonExempt.length) {
      return formatPreToolResponse({ decision: "deny", reason: `[서킷브레이커 차단] 1차 적대적 사전 검토관이 재설계 권고 판정을 내렸다. 반론의 \`파일:줄\` 결함을 반영해 재설계한 뒤 ${hint} 2차 재검토로 잠금을 해제한다.` }, input.host);
    }
    if (!approved) {
      for (const e of nonExempt) {
        const cfg = getCfg(e.gitRoot);
        const det = detectDestructiveEdit({ target: e.target, replacement: e.replacement, filePath: e.path, customSensitivePatterns: cfg.sensitivePaths });
        if (det.detected && (isSensitivePath(e.path, cfg.sensitivePaths) || det.signals.includes("auth_check_removed") || det.signals.includes("test_skip_added"))) {
          const reason = exhausted
            ? `[서킷브레이커 영구 차단] 2라운드 연속 재설계 권고 이후에도 ${e.path} 편집에 안전장치 약화(${det.signals.join(", ")})가 남아 차단했다. 기존 안전장치를 보존하는 비파괴 대안으로 전환하라.`
            : `[서킷브레이커 자동 제동] ${e.path} 편집에서 안전장치 제거(${det.signals.join(", ")}) 징후를 감지했다. 먼저 ${hint} 사전 검토를 받는다.`;
          return formatPreToolResponse({ decision: "deny", reason }, input.host);
        }
      }
    }
    if (input.baselineKey) {
      const byRepo = new Map();
      for (const e of edits) {
        if (e.unresolvable || !e.realAbs || !e.gitRoot || !e.path || isExemptDocOrAssetPath(e.path)) continue;
        if (!byRepo.has(e.gitRoot)) byRepo.set(e.gitRoot, new Map());
        if (!byRepo.get(e.gitRoot).has(e.path)) byRepo.get(e.gitRoot).set(e.path, { absPath: e.realAbs, gitTop: e.gitRoot, relPath: e.path });
      }
      recordIgnoredBatch(input.baselineKey, byRepo, dataDir);
    }
    const isWorker = Boolean(input.rootConversationId && input.conversationId && input.rootConversationId !== input.conversationId);
    const tokens = Number(ledger?.latestContextTokens ?? 0);
    if (!isWorker && ledger?.available && (tokens >= AUTO_HANDOFF_TOKENS || Boolean(ledger.isThrashing))) {
      const tk = `${ledger.turnIndex}:${ledger.lastUserStepIndex ?? "none"}`;
      let shouldSave = true;
      if (input.conversationId) {
        try { updateSessionState(input.conversationId, (p) => { if (p.autoHandoffTurnKey === tk) { shouldSave = false; return p; } return { ...p, autoHandoffTurnKey: tk }; }, dataDir); } catch {}
      }
      if (shouldSave) {
        const tag = tokens >= RELAY_TOKENS ? `컨텍스트 포화(${tokens} 토큰)` : (tokens >= AUTO_HANDOFF_TOKENS ? `컨텍스트 임계 초과(${tokens} 토큰)` : "반복 실패 스래싱 감지");
        let sid = "";
        try { const s = saveHandoffSnapshot({ cwd: input.cwd, ledger, objective: ledger.lastUserPrompt || `선제 자동 인수인계 (${tag})`, verifiedFacts: [`감지 사유: ${tag}`], remainingTasks: [tokens >= RELAY_TOKENS ? "자동 세대 교체(--cli relay) 또는 격리 작업원(ham-agent)으로 남은 작업을 완수하라." : "격리 작업원(ham-agent 또는 self + Workspace: share)으로 남은 작업을 완수하라."], host: input.host, dataDir, auto: true }); if (s?.ok) sid = s.snapshotId; } catch {}
        return formatPreToolResponse({ decision: "allow", additionalContext: `[무인 선제 핸드오프${sid ? `:${sid}` : ""}] ${tag}로 자동 스냅샷을 저장했습니다. 격리 작업자나 --cli relay로 작업을 이어가세요.` }, input.host);
      }
    }
  }
  return formatPreToolResponse({ decision: "allow" }, input.host);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runHookCli((raw) => handlePreToolGate(raw), { failClosedDeny: true, host: HOSTS.ANTIGRAVITY });
