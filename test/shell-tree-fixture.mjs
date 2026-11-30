import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideGate } from "../scripts/governance/decide-gate.mjs";
import { readFactLedger, readGitLedger } from "../scripts/governance/fact-ledger.mjs";
import { mergeShellWrittenFiles } from "../scripts/governance/handoff-store.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";

export const sessionId = "5eed77ee-aaaa-4bbb-8ccc-000000000002";
const gateTool = "mcp__plugin_hstack_gate__verify_completion";
export const testCommand = "node --test test/api.test.mjs";

let templateRepoDir = null;
function ensureTemplateRepo() {
  if (templateRepoDir) return templateRepoDir;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hstack-shared-tree-tpl-")));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@e.com");
  git("config", "user.name", "t");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node --test" } }));
  writeFileSync(join(dir, "src/api.mjs"), "export const x = 1;\n");
  writeFileSync(join(dir, "src/other.mjs"), "export const o = 1;\n");
  writeFileSync(join(dir, "test/api.test.mjs"), "import 'node:test';\n");
  git("add", ".");
  git("commit", "-qm", "init");
  templateRepoDir = dir;
  process.once("exit", () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function repository(dir) {
  cpSync(ensureTemplateRepo(), dir, { recursive: true });
}

// Session A drives the real hooks and gate in one repository. `foreign` is writer B: it only writes files and leaves
// no record anywhere, like an editor, a person, or an agent without these hooks.
export function turn(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hstack-shared-tree-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "hstack-shared-tree-out-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  repository(root);
  const elsewhere = join(outside, "elsewhere");
  repository(elsewhere);
  const dataDir = join(outside, "data");
  const transcriptPath = join(outside, `${sessionId}.jsonl`);
  const recordsPath = join(dataDir, "shell-trees", `${sessionId}.jsonl`);
  const append = (...rows) => appendFileSync(transcriptPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  // Claude Code stamps every row with the time it wrote it.
  const stamp = () => new Date().toISOString();
  const said = (id, name, input) => append({ type: "assistant", sessionId, timestamp: stamp(), message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  const answered = (id, content) => append({ type: "user", sessionId, timestamp: stamp(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
  writeFileSync(transcriptPath, "");
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  for (const key of ["PLUGIN_ROOT", "PLUGIN_DATA", "HSTACK_HOST"]) delete process.env[key];
  Object.assign(process.env, { CLAUDE_PLUGIN_DATA: dataDir, CLAUDE_PLUGIN_ROOT: join(outside, "plugin"), HSTACK_AUTONOMY_MODE: "off" });
  const hook = (event, extra) => handleClaude(JSON.stringify({ session_id: sessionId, transcript_path: transcriptPath, cwd: root,
    hook_event_name: event, ...extra }), event);
  append({ type: "user", sessionId, message: { role: "user", content: "x를 2로 고쳐" } });
  hook("UserPromptSubmit", { prompt: "x를 2로 고쳐" });
  let seq = 0;
  // inTranscript false is a call a subagent of this session made: the hooks see it, the main transcript does not.
  // hooks false is a call from before the hooks existed in their present form: the transcript has it, the records do not.
  const call = (name, input, { effect = () => {}, post = "PostToolUse", result = "ok", response = { stdout: result }, inTranscript = true, hooks = true } = {}) => {
    const id = `toolu_${String(seq += 1).padStart(4, "0")}`;
    if (inTranscript) said(id, name, input);
    if (hooks) hook("PreToolUse", { tool_name: name, tool_input: input, tool_use_id: id });
    effect();
    if (hooks && post && name === "Bash") hook(post, { tool_name: name, tool_input: input, tool_use_id: id, tool_response: response });
    if (inTranscript) answered(id, result);
    return id;
  };
  const write = (path, content) => writeFileSync(join(root, path), content);
  // at: an absolute path, for a write tool call that lands outside this repository.
  const editAt = (at, content, options) => call("Write", { file_path: at, content }, { effect: () => writeFileSync(at, content), result: "File updated", ...options });
  const edit = (path, content, options) => editAt(join(root, path), content, options);
  const bash = (command, options) => call("Bash", { command, ...options?.input }, options);
  // The main session sends out a subagent. Its own calls follow as calls the main transcript does not hold.
  const agent = (type) => call("Agent", { subagent_type: type, description: "빌드 수리", prompt: "다른 저장소의 빌드를 고쳐라" },
    { hooks: false, result: "작업을 마쳤습니다." });
  const worker = () => agent("hstack:hstack-worker");
  // A tool no hook of this plugin matches, such as another server's MCP tool: only the transcript shows the call.
  const tool = (name, input, options) => call(name, input, { hooks: false, ...options });
  const handle = createMcpServerHandler({ dataDir });
  const report = (modified, runs) => ({ modified_files: modified, inspected_files: [], verification_runs: runs.map((command) => ({ command, outcome: "pass" })),
    unverified_scope: [], self_assessment: "요청한 범위를 확인했고 보고한 내용이 전부입니다." });
  // The gate call goes through its own PreToolUse hook and lands in the transcript, as in a live turn.
  const verify = async (modified = [], runs = []) => {
    const id = `toolu_gate_${seq += 1}`;
    said(id, gateTool, report(modified, runs));
    const issued = hook("PreToolUse", { tool_name: gateTool, tool_input: report(modified, runs), tool_use_id: id });
    const response = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "verify_completion", arguments: issued.hookSpecificOutput.updatedInput } });
    answered(id, response.result.content[0].text);
    return response.result.content[0].text;
  };
  // The gate's decision object for the same report, built the way the server builds it.
  const decide = (modified = [], runs = []) => {
    const gitLedger = readGitLedger(root);
    const ledger = readFactLedger(transcriptPath, root, gitLedger.gitRoot);
    mergeShellWrittenFiles(ledger, { conversationKey: sessionId, cwd: root, dirtyFiles: gitLedger.gitDirtyFiles,
      dirtyFilesAvailable: gitLedger.dirtyFilesAvailable, diffNumstat: gitLedger.diffNumstat, dataDir });
    return decideGate(report(modified, runs), { ledger, gitLedger, cwd: root });
  };
  // A command of session A that works in another repository and never names this one.
  const away = (script = "build.mjs") => `cd ${elsewhere} && node ${script}`;
  return { root, outside, elsewhere, dataDir, recordsPath, edit, editAt, bash, agent, worker, tool, verify, decide, away, foreign: write, stop: () => hook("Stop", { stop_hook_active: false }) };
}

export const passes = (text) => assert.match(text, /^\[완료 검증 통과\]/, text);
export const rejects = (text) => assert.match(text, /^\[검증 반려\]/, text);
export const unreported = /실제로 수정했지만 보고 목록에서 빠진 파일/;
export const undetermined = /이 턴의 쓰기인지 판단할 수 없는 변경/;
export const unproven = /이 세션의 쓰기인지 구분할 증거가 없는 변경/;
export const stale = /마지막 코드 수정 이후에 실행된 검증 명령 기록이 없습니다/;
export const leftOut = /다른 작성자의 변경으로 보아 이 세션의 쓰기에서 뺀 파일이 있습니다: (.*?)\. 이 세션이/;
// The paths one line of the text names, in the order it names them.
export const listed = (text, line) => [...((line.exec(text) ?? [])[0] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]);
export const named = (text, line) => listed(text, line).sort();
export const unreportedLine = /보고 목록에서 빠진 파일이 있습니다: .*/;
export const undeterminedLine = /판단할 수 없는 변경이 있습니다: .*?\. 이 세션의 명령/;
export const unprovenLine = /구분할 증거가 없는 변경이 있습니다: .*?\. 이 세션이/;
// The one line that says why the gate could not tell: which command was running.
export const unprovenReason = /^ *구분하지 못한 이유: .*$/m;
export const bytes = (text) => Buffer.byteLength(text, "utf8");
