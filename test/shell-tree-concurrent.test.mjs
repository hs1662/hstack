import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { decideGate } from "../scripts/governance/decide-gate.mjs";
import { readFactLedger, readGitLedger } from "../scripts/governance/fact-ledger.mjs";
import { mergeShellWrittenFiles } from "../scripts/governance/handoff-store.mjs";
import { recordShellTreeWrite, shellCallLeavesRootAlone } from "../scripts/governance/shell-tree.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";

const sessionId = "5eed77ee-aaaa-4bbb-8ccc-000000000002";
const gateTool = "mcp__plugin_hstack_gate__verify_completion";
const testCommand = "node --test test/api.test.mjs";

function repository(dir) {
  mkdirSync(dir, { recursive: true });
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
}

// Session A drives the real hooks and gate in one repository. `foreign` is writer B: it only writes files and leaves
// no record anywhere, like an editor, a person, or an agent without these hooks.
function turn(t) {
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
const passes = (text) => assert.match(text, /^\[완료 검증 통과\]/, text);
const rejects = (text) => assert.match(text, /^\[검증 반려\]/, text);
const unreported = /실제로 수정했지만 보고 목록에서 빠진 파일/;
const undetermined = /이 턴의 쓰기인지 판단할 수 없는 변경/;
const unproven = /이 세션의 쓰기인지 구분할 증거가 없는 변경/;
const stale = /마지막 코드 수정 이후에 실행된 검증 명령 기록이 없습니다/;
const leftOut = /다른 작성자의 변경으로 보아 이 세션의 쓰기에서 뺀 파일이 있습니다: (.*?)\. 이 세션이/;
// The paths one line of the text names, in the order it names them.
const listed = (text, line) => [...((line.exec(text) ?? [])[0] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]);
const named = (text, line) => listed(text, line).sort();
const unreportedLine = /보고 목록에서 빠진 파일이 있습니다: .*/;
const undeterminedLine = /판단할 수 없는 변경이 있습니다: .*?\. 이 세션의 명령/;
const unprovenLine = /구분할 증거가 없는 변경이 있습니다: .*?\. 이 세션이/;
// The one line that says why the gate could not tell: which command was running.
const unprovenReason = /^ *구분하지 못한 이유: .*$/m;
const bytes = (text) => Buffer.byteLength(text, "utf8");

test("another writer's files, written while this session's command ran elsewhere and between its calls, are not this session's", async (t) => {
  const r = turn(t);
  r.bash(r.away(), { effect: () => r.foreign("src/theirs-during.mjs", "export const b = 1;\n") });
  r.foreign("src/theirs-between.mjs", "export const b = 2;\n");
  r.bash(r.away("check.mjs"));
  r.foreign("src/theirs-after.mjs", "export const b = 3;\n");
  const text = await r.verify([]);
  assert.doesNotMatch(text, unreported, text);
  assert.doesNotMatch(text, stale, text);
  passes(text);
  assert.deepEqual(named(text, leftOut), ["src/theirs-after.mjs", "src/theirs-between.mjs", "src/theirs-during.mjs"], text);
});

test("a long command in another repository, with the other writer writing only while it runs, passes with nothing reported", async (t) => {
  const cases = {
    "main session": (r) => r.bash(r.away("serve-and-capture.mjs"), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") }),
    "subagent of the session": (r) => {
      r.bash("git status --short");
      r.bash(r.away("serve-and-capture.mjs"), { inTranscript: false, effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
    },
    "wait on a log outside the repository": (r) => {
      const log = join(r.outside, "run.log");
      r.bash(`until grep -q '^exit' ${log}; do sleep 5; done; grep -c . ${log}`, { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
    },
  };
  for (const [label, run] of Object.entries(cases)) {
    const r = turn(t);
    run(r);
    const text = await r.verify([]);
    assert.doesNotMatch(text, unreported, label);
    assert.doesNotMatch(text, stale, label);
    assert.doesNotMatch(text, undetermined, label);
    passes(text);
  }
});

test("a file this session wrote still rejects when left out of the report, and the other writer's files stay off that list", async (t) => {
  const own = "sed -i 's/1/5/' src/other.mjs";
  const cases = {
    "write tool": [(r) => r.edit("src/api.mjs", "export const x = 2;\n"), "src/api.mjs"],
    "command run in this repository": [(r) => r.bash(own, { effect: () => r.foreign("src/other.mjs", "export const o = 5;\n") }), "src/other.mjs"],
  };
  for (const [label, [writeOwn, path]] of Object.entries(cases)) {
    const r = turn(t);
    r.bash(r.away(), { effect: () => r.foreign("src/theirs-during.mjs", "export const b = 1;\n") });
    r.foreign("src/theirs-between.mjs", "export const b = 2;\n");
    writeOwn(r);
    const text = await r.verify([]);
    rejects(text);
    assert.deepEqual(named(text, unreportedLine), [path], `${label}: ${text}`);
    assert.doesNotMatch(text, undetermined, label);
  }
});

test("the other writer's writes do not make this session's verification stale, and this session's own later write still does", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  r.bash(r.away(), { effect: () => r.foreign("src/theirs-during.mjs", "export const b = 1;\n") });
  r.foreign("src/theirs-between.mjs", "export const b = 2;\n");
  passes(await r.verify(["src/api.mjs"], [testCommand]));
  r.bash("git status --short");
  r.foreign("src/theirs-later.mjs", "export const b = 3;\n");
  assert.notEqual(r.stop().decision, "block", "the other writer's write after the passing gate does not send Stop back to it");
  const later = "sed -i 's/2/3/' src/api.mjs";
  r.bash(later, { effect: () => r.foreign("src/api.mjs", "export const x = 3;\n") });
  assert.equal(r.stop().decision, "block", "this session's own write after the passing gate does");
  const text = await r.verify(["src/api.mjs"], [testCommand]);
  rejects(text);
  assert.match(text, stale, text);
});

test("a background call that runs in this repository keeps later changes blocked, under a reason that does not say this session wrote them", async (t) => {
  for (const start of [
    (r) => r.bash("node scripts/watch.mjs", { input: { run_in_background: true } }),
    (r) => r.bash("nohup node scripts/watch.mjs > watch.log 2>&1 &"),
  ]) {
    const r = turn(t);
    start(r);
    r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
    const text = await r.verify([]);
    rejects(text);
    assert.deepEqual(named(text, undeterminedLine), ["src/theirs.mjs"], text);
    assert.doesNotMatch(text, unreported, text);
    assert.doesNotMatch(text, stale, text);
    const decision = r.decide([]);
    assert.deepEqual(decision.details.undeterminedChanges, ["src/theirs.mjs"]);
    assert.deepEqual(decision.blockedRules, ["R11_UNDETERMINED_CHANGE"]);
  }
});

test("a background call that runs in another repository does not hold the other writer's changes against this session", async (t) => {
  for (const start of [
    (r) => r.bash(r.away("server.mjs"), { input: { run_in_background: true } }),
    (r) => r.bash(`cd ${r.elsewhere} && nohup node server.mjs > server.log 2>&1 &`),
  ]) {
    const r = turn(t);
    r.edit("src/api.mjs", "export const x = 2;\n");
    r.bash(testCommand);
    start(r);
    r.bash(r.away(), { effect: () => r.foreign("src/theirs-during.mjs", "export const b = 1;\n") });
    r.foreign("src/theirs-after.mjs", "export const b = 2;\n");
    passes(await r.verify(["src/api.mjs"], [testCommand]));
  }
});

test("a call that never reported its end, or whose record carries an extra line, keeps later changes blocked", async (t) => {
  const cases = {
    "no PostToolUse": (r) => r.bash("node scripts/gen.mjs", { post: null }),
    "forged line": (r) => {
      const id = r.bash("node scripts/gen.mjs");
      const rows = readFileSync(r.recordsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      appendFileSync(r.recordsPath, `${JSON.stringify(rows.findLast((row) => row.id === id && row.phase === "after"))}\n`);
    },
  };
  for (const [label, run] of Object.entries(cases)) {
    const r = turn(t);
    run(r);
    r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
    r.foreign("src/theirs-after.mjs", "export const b = 2;\n");
    const text = await r.verify([]);
    rejects(text);
    assert.deepEqual(named(text, undeterminedLine), ["src/theirs-after.mjs", "src/theirs.mjs"], `${label}: ${text}`);
  }
});

test("a write tool's file is this session's even when it changed between calls, and so is a subagent's", async (t) => {
  const cases = {
    "main session": (r) => r.edit("src/other.mjs", "export const o = 2;\n"),
    "subagent of the session": (r) => r.edit("src/other.mjs", "export const o = 2;\n", { inTranscript: false }),
  };
  for (const [label, writeOwn] of Object.entries(cases)) {
    const r = turn(t);
    r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
    writeOwn(r);
    r.bash(r.away("check.mjs"));
    const text = await r.verify([]);
    rejects(text);
    assert.deepEqual(named(text, unreportedLine), ["src/other.mjs"], `${label}: ${text}`);
  }
});

test("a change during this session's own command in the repository goes by what else the records show", async (t) => {
  const opaque = "node scripts/gen.mjs";
  const cases = {
    // No sign of anyone else: the change stays this session's, as it always was, and the gate says only timing ties it.
    "no other writer seen": [(r) => r.bash(opaque, { effect: () => r.foreign("src/cold.mjs", "export const c = 1;\n") }),
      (text) => { rejects(text); assert.deepEqual(named(text, unprovenLine), ["src/cold.mjs"], text); assert.doesNotMatch(text, unreported, text); }],
    // Another writer is at work and the command does not name the path: nobody can tell, and the gate says so.
    "another writer seen, path changed only during the command": [(r) => {
      r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
      r.bash(opaque, { effect: () => r.foreign("src/cold.mjs", "export const c = 1;\n") });
    }, (text) => {
      rejects(text);
      assert.deepEqual(named(text, undeterminedLine), ["src/cold.mjs"], text);
      assert.doesNotMatch(text, unreported, text);
      assert.deepEqual(named(text, leftOut), ["src/theirs.mjs"], text);
    }],
    // The command names the path, so the other writer touching the same file does not take it off this session.
    "command names the path": [(r) => {
      r.bash(r.away(), { effect: () => r.foreign("src/other.mjs", "export const o = 4;\n") });
      r.bash("sed -i 's/4/5/' src/other.mjs", { effect: () => r.foreign("src/other.mjs", "export const o = 5;\n") });
    }, (text) => { rejects(text); assert.deepEqual(named(text, unreportedLine), ["src/other.mjs"], text); }],
    // Another writer touched the same path, but that does not explain the separate active change.
    "path also changed while this session was away": [(r) => {
      r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
      r.bash(opaque, { effect: () => r.foreign("src/theirs.mjs", "export const b = 2;\n") });
    }, (text) => {
      rejects(text);
      assert.deepEqual(named(text, undeterminedLine), ["src/theirs.mjs"], text);
      assert.doesNotMatch(text, unreported, text);
      assert.doesNotMatch(text, leftOut, text);
    }],
  };
  for (const [label, [run, check]] of Object.entries(cases)) {
    const r = turn(t);
    run(r);
    const text = await r.verify([]);
    try { check(text); } catch (err) { err.message = `${label}: ${err.message}`; throw err; }
  }
});

test("an in-repository generator's write is not external just because a peer wrote the same file between calls", async (t) => {
  const r = turn(t);
  const path = "src/api.mjs";
  const generated = "export const x = 77;\n";
  const script = join(r.outside, "generate.mjs");
  writeFileSync(script,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(path)}, ${JSON.stringify(generated)});\n`);
  r.bash(r.away());
  r.foreign(path, "export const x = 11;\n");
  r.bash(r.away("check.mjs"));
  r.bash(testCommand);
  r.bash(`node ${script}`, { effect: () => execFileSync(process.execPath, [script], { cwd: r.root }) });
  assert.equal(readFileSync(join(r.root, path), "utf8"), generated);

  const omitted = await r.verify([], [testCommand]);
  rejects(omitted);
  assert.deepEqual(named(omitted, undeterminedLine), [path], omitted);
  assert.ok(!named(omitted, leftOut).includes(path), omitted);
  const reported = await r.verify([path], [testCommand]);
  rejects(reported);
  assert.match(reported, stale, reported);
  assert.doesNotMatch(reported, undetermined, reported);
});

test("a background process of this repository that rewrites a file a peer changed earlier is not left to the peer", async (t) => {
  const r = turn(t);
  const path = "src/api.mjs";
  const generated = "export const x = 99;\n";
  const script = join(r.outside, "late.mjs");
  writeFileSync(script,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(path)}, ${JSON.stringify(generated)});\n`);
  r.bash(r.away());
  r.foreign(path, "export const x = 11;\n");
  r.bash(r.away("check.mjs"));
  r.bash(`node ${script}`, { input: { run_in_background: true }, effect: () => execFileSync(process.execPath, [script], { cwd: r.root }) });
  assert.equal(readFileSync(join(r.root, path), "utf8"), generated);
  r.bash(r.away());

  const text = await r.verify([]);
  rejects(text);
  assert.ok(!named(text, leftOut).includes(path), text);
  const decision = r.decide([]);
  assert.ok(!(decision.details.unattributedChanges ?? []).includes(path));
  assert.deepEqual(decision.blockedRules, ["R11_UNDETERMINED_CHANGE"]);
  assert.deepEqual(decision.details.undeterminedChanges, [path]);
});

test("the gate keeps five 447-character paths this session's command named inside 2 KB", async (t) => {
  const r = turn(t);
  const folder = "x".repeat(205) + "한".repeat(15);
  mkdirSync(join(r.root, folder));
  const paths = Array.from({ length: 5 }, (_, i) => `${folder}/${"w".repeat(220)}-${i}.mjs`);
  for (const path of paths) {
    assert.equal(path.length, 447);
    r.bash(`printf 'export const n = 1;\\n' > ${path}`, { effect: () => r.foreign(path, "export const n = 1;\n") });
  }
  const decision = r.decide([]);
  assert.deepEqual([...decision.details.unreportedModified].sort(), paths);
  assert.ok(decision.blockedRules.includes("R4_UNREPORTED_MODIFIED"));
  const text = await r.verify([]);
  rejects(text);
  assert.match(text, unreported, text);
  assert.ok(bytes(text) <= 2048, `${bytes(text)} bytes`);
  const shown = named(text, unreportedLine);
  assert.ok(shown.length > 0 && shown.length < paths.length && shown.every((file) => paths.includes(file)), text);
  assert.match(unreportedLine.exec(text)[0], new RegExp(`외 ${paths.length - shown.length}개`), text);
});

test("a change nobody could attribute makes no check stale until the report claims it", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
  r.bash("node scripts/gen.mjs", { effect: () => r.foreign("src/cold.mjs", "export const c = 1;\n") });
  const text = await r.verify(["src/api.mjs"], [testCommand]);
  rejects(text);
  assert.deepEqual(named(text, undeterminedLine), ["src/cold.mjs"], text);
  assert.doesNotMatch(text, stale, text);
  assert.doesNotMatch(text, unreported, text);
  assert.deepEqual(r.decide(["src/api.mjs"], [testCommand]).blockedRules, ["R11_UNDETERMINED_CHANGE"]);
  // Claimed, it is this session's write made after the test run, and the check is stale as it always was.
  const claimed = await r.verify(["src/api.mjs", "src/cold.mjs"], [testCommand]);
  rejects(claimed);
  assert.match(claimed, stale, claimed);
  assert.doesNotMatch(claimed, undetermined, claimed);
});

test("reading a file the other writer is changing does not make it this session's write, and writing it still does", async (t) => {
  let n = 1;
  const touch = (r) => () => r.foreign("src/other.mjs", `export const o = ${n += 1};\n`);
  const readers = {
    // The classifier's own read-only: the hooks do not measure it at all.
    "grep through a pipe": (r) => { r.bash(r.away()); r.bash("grep -n export src/other.mjs | head -3", { effect: touch(r) }); },
    // Measured, and read as leaving the repository alone.
    "sed -n": (r) => r.bash("sed -n 1,5p src/other.mjs", { effect: touch(r) }),
    "sed -n through a pipe": (r) => r.bash("sed -n '1,5p' src/other.mjs | grep -n export", { effect: touch(r) }),
  };
  for (const [label, run] of Object.entries(readers)) {
    const r = turn(t);
    run(r);
    const text = await r.verify([]);
    assert.doesNotMatch(text, unreported, `${label}: ${text}`);
    assert.doesNotMatch(text, undetermined, label);
    passes(text);
  }
  // The reads don't name a write, but the opaque part makes this an active window, not a quiet one.
  const mixed = turn(t);
  mixed.bash(mixed.away(), { effect: touch(mixed) });
  mixed.bash("grep -c export src/other.mjs; sed -n 1,5p src/other.mjs; node scripts/gen.mjs", { effect: touch(mixed) });
  const mixedText = await mixed.verify([]);
  rejects(mixedText);
  assert.doesNotMatch(mixedText, unreported, mixedText);
  assert.deepEqual(named(mixedText, undeterminedLine), ["src/other.mjs"], mixedText);
  const writers = {
    "sed -i": "grep -c export src/other.mjs; sed -i 's/1/5/' src/other.mjs",
    "redirect": "node scripts/gen.mjs > src/other.mjs",
    "program fed by a heredoc": "python3 - <<'EOF'\nopen('src/other.mjs', 'w').write('export const o = 0;')\nEOF",
  };
  for (const [label, command] of Object.entries(writers)) {
    const r = turn(t);
    r.bash(r.away(), { effect: touch(r) });
    r.bash(command, { effect: touch(r) });
    const text = await r.verify([]);
    rejects(text);
    assert.deepEqual(named(text, unreportedLine), ["src/other.mjs"], `${label}: ${text}`);
  }
});

test("a worker whose calls show in the records is read like any other call of the session", async (t) => {
  const elsewhereOnly = turn(t);
  elsewhereOnly.worker();
  elsewhereOnly.bash(elsewhereOnly.away(), { inTranscript: false, effect: () => elsewhereOnly.foreign("src/theirs-during.mjs", "export const b = 1;\n") });
  elsewhereOnly.editAt(join(elsewhereOnly.elsewhere, "src/api.mjs"), "export const x = 9;\n", { inTranscript: false });
  elsewhereOnly.foreign("src/theirs-between.mjs", "export const b = 2;\n");
  elsewhereOnly.bash("git status --short");
  const text = await elsewhereOnly.verify([]);
  assert.doesNotMatch(text, unreported, text);
  assert.doesNotMatch(text, undetermined, text);
  passes(text);
  assert.deepEqual(named(text, leftOut), ["src/theirs-between.mjs", "src/theirs-during.mjs"], text);

  // The subagent's own command line is in no transcript the gate reads, so only timing ties its change to the session.
  const wroteHere = {
    "write tool": [(r) => r.edit("src/other.mjs", "export const o = 2;\n", { inTranscript: false }), unreportedLine],
    "command in this repository": [(r) => r.bash("sed -i 's/1/5/' src/other.mjs", { inTranscript: false, effect: () => r.foreign("src/other.mjs", "export const o = 5;\n") }), unprovenLine],
  };
  for (const [label, [own, line]] of Object.entries(wroteHere)) {
    const r = turn(t);
    r.worker();
    r.bash(r.away(), { inTranscript: false });
    own(r);
    // The gate compares the tree only in a turn whose own transcript holds a shell call.
    r.bash("git status --short");
    const rejected = await r.verify([]);
    rejects(rejected);
    assert.deepEqual(named(rejected, line), ["src/other.mjs"], `${label}: ${rejected}`);
  }
});

test("a worker whose calls left no line keeps changes blocked, as ones nobody could attribute", async (t) => {
  const theirs = (r) => () => r.foreign("src/theirs.mjs", "export const b = 1;\n");
  const cases = {
    "the session measured a call of its own": (r) => r.bash(r.away(), { effect: theirs(r) }),
    "nothing was measured": (r) => r.bash("git status --short", { effect: theirs(r) }),
  };
  for (const [label, run] of Object.entries(cases)) {
    const r = turn(t);
    r.worker();
    run(r);
    const text = await r.verify([]);
    rejects(text);
    assert.deepEqual(named(text, undeterminedLine), ["src/theirs.mjs"], `${label}: ${text}`);
    assert.doesNotMatch(text, unreported, label);
    assert.doesNotMatch(text, stale, label);
  }
});

test("when the hooks missed one of this session's calls, a change is undetermined only where another writer shows", async (t) => {
  const shows = turn(t);
  shows.bash("node scripts/gen.mjs", { hooks: false });
  shows.bash(shows.away(), { effect: () => shows.foreign("src/theirs.mjs", "export const b = 1;\n") });
  const text = await shows.verify([]);
  rejects(text);
  assert.deepEqual(named(text, undeterminedLine), ["src/theirs.mjs"], text);
  assert.doesNotMatch(text, unreported, text);

  const plain = turn(t);
  plain.bash("node scripts/gen.mjs", { hooks: false, effect: () => plain.foreign("src/cold.mjs", "export const c = 1;\n") });
  const asBefore = await plain.verify([]);
  rejects(asBefore);
  assert.deepEqual(named(asBefore, unreportedLine), ["src/cold.mjs"], asBefore);
  assert.doesNotMatch(asBefore, undetermined, asBefore);
});

test("a write tool's line goes under the repository its path lies in", async (t) => {
  const r = turn(t);
  const lines = (id) => readFileSync(r.recordsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((row) => row.id === id && row.phase === "write").map((row) => [row.root, row.paths]);
  const here = r.edit("src/api.mjs", "export const x = 2;\n", { inTranscript: false });
  const there = r.editAt(join(r.elsewhere, "src/other.mjs"), "export const o = 9;\n", { inTranscript: false });
  const nowhere = r.editAt(join(r.outside, "loose.mjs"), "export const l = 1;\n", { inTranscript: false });
  assert.deepEqual(lines(here), [[r.root, ["src/api.mjs"]]]);
  assert.deepEqual(lines(there), [[r.elsewhere, ["src/other.mjs"]]]);
  assert.ok(lines(nowhere).every(([root]) => root !== r.root && root !== r.elsewhere), JSON.stringify(lines(nowhere)));
  // The other writer changes the file of the same name here: the other repository's line does not make it this session's.
  r.bash(r.away(), { effect: () => r.foreign("src/other.mjs", "export const o = 3;\n") });
  const text = await r.verify([]);
  rejects(text);
  assert.deepEqual(named(text, unreportedLine), ["src/api.mjs"], text);
});

test("a write line that could not hold every path of its call gives nothing to another writer", async (t) => {
  const r = turn(t);
  recordShellTreeWrite({ dataDir: r.dataDir, conversationKey: sessionId, toolUseId: "toolu_many", cwd: r.root,
    paths: Array.from({ length: 65 }, (_, i) => `gen/file-${i}.mjs`) });
  r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
  const text = await r.verify([]);
  rejects(text);
  assert.deepEqual(named(text, undeterminedLine), ["src/theirs.mjs"], text);
});

test("a failed measurement, an unreadable record file, or a record line in the old form leaves the gate where it was", async (t) => {
  const tree = (digit) => digit.repeat(40);
  const cases = {
    // git init leaves a nested repository, which the tree cannot measure from then on.
    "measurement fails after the call": (r) => r.bash("git init -q zz", { effect: () => {
      execFileSync("git", ["init", "-q", "zz"], { cwd: r.root });
      r.foreign("src/theirs.mjs", "export const b = 1;\n");
    } }),
    "record file cannot be read": (r) => {
      r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
      rmSync(r.recordsPath);
      mkdirSync(r.recordsPath);
    },
    "record lines without the path fields": (r) => {
      const id = r.bash("node scripts/gen.mjs", { hooks: false, effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
      mkdirSync(join(r.dataDir, "shell-trees"), { recursive: true });
      for (const [phase, oid] of [["before", tree("a")], ["after", tree("b")]]) {
        appendFileSync(r.recordsPath, `${JSON.stringify({ id, phase, root: r.root, tree: oid, head: tree("c"), at: new Date().toISOString() })}\n`);
      }
    },
  };
  for (const [label, run] of Object.entries(cases)) {
    const r = turn(t);
    run(r);
    const text = await r.verify([]);
    rejects(text);
    assert.ok(named(text, unreportedLine).includes("src/theirs.mjs"), `${label}: ${text}`);
  }
});

test("a commit this session made is still this session's change", async (t) => {
  const r = turn(t);
  r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") });
  const commit = "sed -i 's/1/7/' src/api.mjs && git commit -qam own";
  r.bash(commit, { effect: () => execFileSync("bash", ["-c", commit], { cwd: r.root }) });
  const text = await r.verify([]);
  rejects(text);
  assert.deepEqual(named(text, unreportedLine), ["src/api.mjs"], text);
});

// Decision 1, first condition: a passing report still shows every path the gate gave to another writer.
test("the note names every path the gate left to another writer, and counts the rest only when 2 KB runs out", async (t) => {
  const nested = "src/generated/deeply/nested";
  const written = (r, count) => {
    const paths = Array.from({ length: count }, (_, i) => `${nested}/module-${String(i).padStart(2, "0")}.mjs`);
    r.bash(r.away());
    mkdirSync(join(r.root, nested), { recursive: true });
    for (const path of paths) r.foreign(path, "export const b = 1;\n");
    r.bash(r.away("check.mjs"));
    return paths;
  };
  const few = turn(t);
  const all = written(few, 12);
  const decision = few.decide([]);
  assert.deepEqual([...decision.details.unattributedChanges].sort(), all);
  assert.deepEqual(decision.details.unreportedModified, []);
  assert.deepEqual(decision.blockedRules, []);
  const whole = await few.verify([]);
  passes(whole);
  assert.deepEqual(named(whole, leftOut), all, whole);
  assert.doesNotMatch(leftOut.exec(whole)[0], /외 \d+개/, whole);

  // More than the answer can hold: the front of the list, then how many are left.
  const many = turn(t);
  const total = written(many, 60);
  const order = many.decide([]).details.unattributedChanges;
  const cut = await many.verify([]);
  passes(cut);
  const shown = listed(cut, leftOut);
  assert.ok(shown.length > 5 && shown.length < total.length, cut);
  assert.deepEqual(shown, order.slice(0, shown.length), cut);
  assert.match(leftOut.exec(cut)[0], new RegExp(`외 ${total.length - shown.length}개`), cut);
  assert.ok(bytes(cut) <= 2048, `${bytes(cut)} bytes`);

  // One path longer than the whole budget is shown by its two ends, never as a bare count.
  const long = turn(t);
  const deep = `${Array.from({ length: 7 }, (_, i) => `${i}${"d".repeat(249)}`).join("/")}/leaf-module.mjs`;
  long.bash(long.away());
  mkdirSync(join(long.root, dirname(deep)), { recursive: true });
  long.foreign(deep, "export const b = 1;\n");
  long.bash(long.away("check.mjs"));
  assert.deepEqual(long.decide([]).details.unattributedChanges, [deep]);
  const clipped = await long.verify([]);
  passes(clipped);
  const [end] = listed(clipped, leftOut);
  assert.ok(end && end.includes("…") && end.startsWith(deep.slice(0, 16)) && end.endsWith("/leaf-module.mjs"), clipped);
  assert.ok(bytes(clipped) <= 2048, `${bytes(clipped)} bytes`);
});

// Decision 1, second condition: passing unreported is not passing unchecked.
test("a change left to another writer is checked like any write of this session once the report claims it", async (t) => {
  const theirs = (r) => () => r.foreign("src/theirs.mjs", "export const b = 1;\n");
  const claim = ["src/api.mjs", "src/theirs.mjs"];
  // Left out of the report, it passes, and the note names it.
  const unclaimed = turn(t);
  unclaimed.edit("src/api.mjs", "export const x = 2;\n");
  unclaimed.bash(testCommand);
  unclaimed.bash(unclaimed.away(), { effect: theirs(unclaimed) });
  const left = await unclaimed.verify(["src/api.mjs"], [testCommand]);
  passes(left);
  assert.deepEqual(named(left, leftOut), ["src/theirs.mjs"], left);

  // Claimed, it is a write made when the records saw it change: after the test run, so the check is stale.
  const claimed = turn(t);
  claimed.edit("src/api.mjs", "export const x = 2;\n");
  claimed.bash(testCommand);
  claimed.bash(claimed.away(), { effect: theirs(claimed) });
  const text = await claimed.verify(claim, [testCommand]);
  rejects(text);
  assert.match(text, stale, text);
  assert.doesNotMatch(text, leftOut, text);
  assert.ok(claimed.decide(claim, [testCommand]).blockedRules.includes("R2_STALE_VERIFICATION"));
  // A test run after it clears the check, as for any write.
  claimed.bash(testCommand);
  passes(await claimed.verify(claim, [testCommand]));

  // Seen before the test run, the same claim needs nothing more.
  const earlier = turn(t);
  earlier.edit("src/api.mjs", "export const x = 2;\n");
  earlier.bash(earlier.away(), { effect: theirs(earlier) });
  earlier.bash(testCommand);
  passes(await earlier.verify(claim, [testCommand]));
});

// Decision 1, the other way round: letting another directory's program pass opens nothing for a command run here.
test("a file this session's own command in the repository wrote still rejects when left out, whoever else is at work", async (t) => {
  const generated = "export const x = 77;\n";
  for (const peer of [false, true]) {
    const r = turn(t);
    const script = join(r.outside, "generate.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync("src/api.mjs", ${JSON.stringify(generated)});\n`);
    if (peer) {
      r.bash(r.away());
      r.foreign("src/theirs.mjs", "export const b = 1;\n");
      r.bash(r.away("check.mjs"));
    }
    r.bash(testCommand);
    r.bash(`node ${script}`, { effect: () => execFileSync(process.execPath, [script], { cwd: r.root }) });
    assert.equal(readFileSync(join(r.root, "src/api.mjs"), "utf8"), generated);
    const text = await r.verify([], [testCommand]);
    rejects(text);
    assert.deepEqual(named(text, peer ? undeterminedLine : unprovenLine), ["src/api.mjs"], text);
    assert.ok(!named(text, leftOut).includes("src/api.mjs"), text);
  }
});

// Decision 2: only the time a tool without a hook line was running is closed, not the turn it ran in.
test("a change made while a tool the hooks keep no line for ran is undetermined, and one made in idle time outside it is another writer's", async (t) => {
  const byTool = (r) => r.tool("mcp__files__write_file", { path: "src/by-tool.mjs", content: "export const m = 1;\n" },
    { effect: () => r.foreign("src/by-tool.mjs", "export const m = 1;\n") });
  const r = turn(t);
  r.bash(r.away());
  r.foreign("src/theirs-idle.mjs", "export const b = 1;\n");
  r.bash(r.away("check.mjs"));
  byTool(r);
  r.bash(r.away("again.mjs"));
  const text = await r.verify([]);
  rejects(text);
  assert.deepEqual(named(text, undeterminedLine), ["src/by-tool.mjs"], text);
  assert.deepEqual(named(text, leftOut), ["src/theirs-idle.mjs"], text);
  assert.doesNotMatch(text, unreported, text);
  assert.doesNotMatch(text, stale, text);
  assert.deepEqual(r.decide([]).blockedRules, ["R11_UNDETERMINED_CHANGE"]);

  // The call is the last thing before the report, so no measurement follows it.
  const last = turn(t);
  last.bash(last.away(), { effect: () => last.foreign("src/theirs-idle.mjs", "export const b = 1;\n") });
  byTool(last);
  const tail = await last.verify([]);
  rejects(tail);
  assert.deepEqual(named(tail, undeterminedLine), ["src/by-tool.mjs"], tail);
  assert.deepEqual(named(tail, leftOut), ["src/theirs-idle.mjs"], tail);

  // A path that changed under this session's own command and again while such a tool ran did not change only
  // during the command, so the gate does not say it did.
  const twice = turn(t);
  twice.bash("node scripts/gen.mjs", { effect: () => twice.foreign("src/cold.mjs", "export const c = 1;\n") });
  twice.tool("mcp__files__write_file", { path: "src/cold.mjs", content: "export const c = 2;\n" },
    { effect: () => twice.foreign("src/cold.mjs", "export const c = 2;\n") });
  twice.bash(twice.away("again.mjs"));
  const again = await twice.verify([]);
  rejects(again);
  assert.deepEqual(named(again, undeterminedLine), ["src/cold.mjs"], again);
  assert.doesNotMatch(again, unproven, again);
  assert.doesNotMatch(again, unreported, again);

  // A tool known to only read opens no such window, and neither does this plugin's own gate call.
  for (const name of ["Read", "Grep", "Glob"]) {
    const known = turn(t);
    known.bash(known.away());
    known.tool(name, { file_path: join(known.root, "src/api.mjs"), pattern: "export" }, { effect: () => known.foreign("src/theirs.mjs", "export const b = 1;\n") });
    known.bash(known.away("check.mjs"));
    const first = await known.verify([]);
    passes(first);
    assert.deepEqual(named(first, leftOut), ["src/theirs.mjs"], `${name}: ${first}`);
    known.foreign("src/theirs-later.mjs", "export const b = 2;\n");
    passes(await known.verify([]));
  }
});

// Decision 3: whatever its type, a subagent that left no call record closes the turn under R11, never under R4's words.
test("a subagent of any type whose calls left no line keeps a change undetermined, and one whose calls show is read as usual", async (t) => {
  const theirs = (r) => () => r.foreign("src/theirs.mjs", "export const b = 1;\n");
  for (const type of ["general-purpose", "Explore", "hstack:hstack-auditor"]) {
    const r = turn(t);
    r.agent(type);
    r.bash(r.away(), { effect: theirs(r) });
    const text = await r.verify([]);
    rejects(text);
    assert.deepEqual(named(text, undeterminedLine), ["src/theirs.mjs"], `${type}: ${text}`);
    assert.doesNotMatch(text, unreported, type);
    assert.doesNotMatch(text, unproven, type);
    assert.doesNotMatch(text, stale, type);
  }

  // Its calls reached the hooks: the records are read as for any other call of the session.
  const shown = turn(t);
  shown.agent("general-purpose");
  shown.bash(shown.away(), { inTranscript: false, effect: () => shown.foreign("src/theirs-during.mjs", "export const b = 1;\n") });
  shown.foreign("src/theirs-between.mjs", "export const b = 2;\n");
  shown.bash("git status --short");
  const free = await shown.verify([]);
  passes(free);
  assert.deepEqual(named(free, leftOut), ["src/theirs-between.mjs", "src/theirs-during.mjs"], free);
  const wrote = turn(t);
  wrote.agent("general-purpose");
  wrote.bash(wrote.away(), { inTranscript: false });
  wrote.edit("src/other.mjs", "export const o = 2;\n", { inTranscript: false });
  wrote.bash("git status --short");
  const own = await wrote.verify([]);
  rejects(own);
  assert.deepEqual(named(own, unreportedLine), ["src/other.mjs"], own);

  // Where the gate has nothing to read the calls from, it still does not say this session modified the file.
  const fallbacks = {
    "record file cannot be read": (r) => { rmSync(r.recordsPath); mkdirSync(r.recordsPath); },
    "no snapshot of the turn's start": (r) => rmSync(join(r.dataDir, "sessions"), { recursive: true, force: true }),
  };
  for (const [label, lose] of Object.entries(fallbacks)) {
    const r = turn(t);
    r.agent("general-purpose");
    r.bash(r.away(), { effect: theirs(r) });
    lose(r);
    const text = await r.verify([]);
    rejects(text);
    assert.deepEqual(named(text, undeterminedLine), ["src/theirs.mjs"], `${label}: ${text}`);
    assert.doesNotMatch(text, unreported, label);
  }
});

// Decision 4: the verdict and the rule stay; the words stop claiming the session modified the file.
test("a change seen only while this session's own command ran in the repository stays blocked, as one nothing tells apart, with the command named", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  r.bash("node scripts/gen.mjs --out build", { effect: () => r.foreign("src/cold.mjs", "export const c = 1;\n") });
  const text = await r.verify(["src/api.mjs"], [testCommand]);
  rejects(text);
  assert.deepEqual(named(text, unprovenLine), ["src/cold.mjs"], text);
  assert.match(unprovenReason.exec(text)?.[0] ?? "", /`node scripts\/gen\.mjs --out build`/, text);
  assert.doesNotMatch(text, unreported, text);
  assert.doesNotMatch(text, undetermined, text);
  // The same verdict under the same rule, and still a write the test run has to come after.
  assert.match(text, stale, text);
  const decision = r.decide(["src/api.mjs"], [testCommand]);
  for (const rule of ["R2_STALE_VERIFICATION", "R4_UNREPORTED_MODIFIED"]) assert.ok(decision.blockedRules.includes(rule), decision.blockedRules.join());
  assert.deepEqual(decision.details.unreportedModified, ["src/cold.mjs"]);
  assert.ok(bytes(text) <= 2048, `${bytes(text)} bytes`);

  // A path the command line names keeps the old words; only the other one goes under the new ones.
  const both = turn(t);
  both.bash("sed -i 's/1/5/' src/other.mjs; node scripts/gen.mjs", { effect: () => {
    both.foreign("src/other.mjs", "export const o = 5;\n");
    both.foreign("src/cold.mjs", "export const c = 1;\n");
  } });
  const mixed = await both.verify([]);
  rejects(mixed);
  assert.deepEqual(named(mixed, unreportedLine), ["src/other.mjs"], mixed);
  assert.deepEqual(named(mixed, unprovenLine), ["src/cold.mjs"], mixed);

  // A subagent's command is in no transcript the gate reads; the line its call left still names it.
  const sub = turn(t);
  sub.agent("general-purpose");
  sub.bash("node scripts/gen.mjs --from subagent", { inTranscript: false, effect: () => sub.foreign("src/cold.mjs", "export const c = 1;\n") });
  sub.bash("git status --short");
  const under = await sub.verify([]);
  rejects(under);
  assert.deepEqual(named(under, unprovenLine), ["src/cold.mjs"], under);
  assert.match(unprovenReason.exec(under)?.[0] ?? "", /`node scripts\/gen\.mjs --from subagent`/, under);

  // A long command line is cut to its start, and the answer with many such paths stays inside 2 KB.
  const long = turn(t);
  const cold = Array.from({ length: 40 }, (_, i) => `src/generated/cold-module-${String(i).padStart(2, "0")}.mjs`);
  mkdirSync(join(long.root, "src/generated"));
  long.bash(`node scripts/gen.mjs ${"--flag=value ".repeat(60)}`.trim(), { effect: () => { for (const path of cold) long.foreign(path, "export const c = 1;\n"); } });
  const packed = await long.verify([]);
  rejects(packed);
  const shown = listed(packed, unprovenLine);
  assert.ok(shown.length > 0 && shown.every((path) => cold.includes(path)), packed);
  const reason = unprovenReason.exec(packed)?.[0] ?? "";
  assert.match(reason, /`node scripts\/gen\.mjs --flag=value [^`]*…`/, packed);
  assert.ok(bytes(reason) < 400, `${bytes(reason)} bytes`);
  assert.ok(bytes(packed) <= 2048, `${bytes(packed)} bytes`);
});

for (const kind of ["external", "R11", "external and R11 together"]) {
  test(`the gate keeps 447-character ${kind} paths inside 2 KB`, async (t) => {
    const r = turn(t);
    const folder = "x".repeat(205) + "한".repeat(15);
    mkdirSync(join(r.root, folder));
    const paths = (tag) => Array.from({ length: 5 }, (_, i) => `${folder}/${tag.repeat(220)}-${i}.mjs`);
    const theirs = kind === "R11" ? [] : paths("y");
    const unsure = kind === "external" ? [] : paths("z");
    for (const path of [...theirs, ...unsure]) assert.equal(path.length, 447);
    const put = (files) => { for (const path of files) r.foreign(path, "export const b = 1;\n"); };
    r.bash(r.away());
    put(theirs);
    if (kind === "R11") r.foreign("src/theirs.mjs", "export const b = 2;\n");
    r.bash(r.away("check.mjs"));
    if (unsure.length) r.bash("node scripts/gen.mjs", { effect: () => put(unsure) });

    const decision = r.decide([]);
    assert.deepEqual([...decision.details.unattributedChanges].sort(), kind === "R11" ? ["src/theirs.mjs"] : theirs);
    assert.deepEqual([...decision.details.undeterminedChanges].sort(), unsure);
    assert.deepEqual(decision.blockedRules, unsure.length ? ["R11_UNDETERMINED_CHANGE"] : []);
    const text = await r.verify([]);
    if (unsure.length) rejects(text);
    else passes(text);
    assert.ok(Buffer.byteLength(text, "utf8") <= 2048, `${Buffer.byteLength(text, "utf8")} bytes`);
    for (const [files, line] of [[theirs, leftOut], [unsure, undeterminedLine]]) {
      if (!files.length) continue;
      assert.match(text, line, text);
      const shown = named(text, line);
      assert.ok(shown.length < files.length, text);
      assert.ok(shown.every((path) => files.includes(path)), text);
      assert.match(line.exec(text)[0], new RegExp(`외 ${files.length - shown.length}개`), text);
    }
  });
}

test("measuring a call adds no git call, whether the tree changed while it ran or not", (t) => {
  const r = turn(t);
  const bin = join(r.outside, "bin");
  const log = join(r.outside, "git-calls.log");
  mkdirSync(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho x >> ${log}\nexec ${real} "$@"\n`, { mode: 0o755 });
  writeFileSync(log, "");
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const calls = (run) => {
    const before = readFileSync(log, "utf8").length;
    run();
    return (readFileSync(log, "utf8").length - before) / 2;
  };
  const unmeasured = calls(() => r.bash("git status --short"));
  // Five calls for the tree and one for HEAD, before and after: what a measured call cost before paths were recorded.
  const measured = 12;
  assert.equal(calls(() => r.bash(r.away())) - unmeasured, measured, "tree unchanged");
  assert.equal(calls(() => r.bash(r.away(), { effect: () => r.foreign("src/theirs.mjs", "export const b = 1;\n") })) - unmeasured, measured, "tree changed");
  assert.equal(calls(() => r.bash("node scripts/gen.mjs", { effect: () => r.foreign("src/cold.mjs", "export const c = 1;\n") })) - unmeasured, measured, "changed in the repository");
  const rows = readFileSync(r.recordsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rows.filter((row) => row.changed).map((row) => row.changed), [["src/theirs.mjs"], ["src/cold.mjs"]]);
});

test("only a command line that cannot reach the repository is taken to leave it alone", (t) => {
  const r = turn(t);
  const log = join(r.outside, "run.log");
  const leaves = (command, options) => shellCallLeavesRootAlone({ command, cwd: r.root, ...options });
  const alone = [
    r.away(),
    `cd ${r.elsewhere} && python3 - <<'EOF'\np='src/a.py'\nopen(p,'w').write('x')\nEOF`,
    `cd ${r.elsewhere} && python3 - <<'EOF'\nfrom ..pkg import x\nprint(f"{x} costs $5", '/')\nEOF`,
    `cd ${r.elsewhere}; H=/usr/local/bin/tool; for i in 1 2 3; do $H send "$i"; done`,
    `OUT=${r.outside}/out; cd ${r.elsewhere} && node build.mjs > $OUT/log.txt`,
    `cd ${r.elsewhere} && node a.mjs; cd ${r.outside} && node b.mjs 2>/dev/null`,
    `until grep -q '^exit' ${log}; do sleep 5; done; grep -c . ${log}`,
    `timeout 110 bash -c 'until grep -q "^exit" ${log}; do sleep 5; done'; grep -E "^=== |^exit" ${log}`,
  ];
  const above = dirname(r.root);
  const name = basename(r.root);
  const reaches = [
    "node scripts/gen.mjs",
    `cd ${r.root} && node scripts/gen.mjs`,
    `cd ${r.elsewhere} && sed -i 's/1/2/' ${r.root}/src/api.mjs`,
    `cd ${r.elsewhere} && sed -i 's/1/2/' "$OLDPWD/src/api.mjs"`,
    `cd ${r.elsewhere} && sed -i 's/1/2/' "$CLAUDE_PROJECT_DIR/src/api.mjs"`,
    `cd ${r.elsewhere} && sed -i 's/1/2/' "$R/src/api.mjs"; R=1`,
    `P=$PWD; cd ${r.elsewhere} && sed -i 's/1/2/' $P/src/api.mjs`,
    `cd ${r.elsewhere} && R=${above}; sed -i 's/1/2/' $R/${name}/src/api.mjs`,
    `cd ${r.elsewhere} && sed -i 's/1/2/' ${above}/"${name}"/src/api.mjs`,
    `cd ${r.elsewhere} && sed -i 's/1/2/' ${above}/*/src/api.mjs`,
    `cd ${r.elsewhere} && find ${above} -name api.mjs -delete`,
    `cd ${r.elsewhere} && sed -i 's/1/2/' ~-/src/api.mjs`,
    `cd ${r.elsewhere} && cd - && node scripts/gen.mjs`,
    `cd ${r.elsewhere} && node a.mjs; cd ${r.root} && node b.mjs`,
    `cd ${r.elsewhere} && node ../../build.mjs`,
    `cd ${r.elsewhere} | true; sed -i 's/1/2/' src/api.mjs`,
    `cd ${r.elsewhere} & sed -i 's/1/2/' src/api.mjs`,
    `cd ${r.elsewhere} || sed -i 's/1/2/' src/api.mjs`,
    `cd ${r.outside}/missing; sed -i 's/1/2/' src/api.mjs`,
    `cd ${above} && node x.mjs`,
    `cd ${r.elsewhere} && python3 -c "import os; os.chdir('/'); open('x','w')"`,
    `cd ${r.elsewhere} && printf $'\\x2f' > path.txt`,
    `until rm -f src/api.mjs; do sleep 1; done`,
    `until grep -q x ${log}; do sleep 1; done > src/out.txt`,
    `timeout 5 bash -c 'sed -i s/1/2/ src/api.mjs'`,
  ];
  for (const command of alone) assert.equal(leaves(command), true, command);
  for (const command of reaches) assert.equal(leaves(command), false, command);
  assert.equal(leaves(r.away(), { powershell: true }), false, "PowerShell is never read this way");
});
