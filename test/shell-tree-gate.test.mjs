import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readShellTreeRecords, unchangedShellCallIds } from "../scripts/governance/shell-tree.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import { handlePostToolUse } from "../scripts/post-tool-use.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";

const sessionId = "5eed77ee-aaaa-4bbb-8ccc-000000000001";
const testCommand = "node --test test/api.test.mjs";
const validateCommand = "timeout 120 agy plugin validate --strict --json . | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>console.log(JSON.parse(s).findings.length))'";
const sedGrepCommand = "sed -n 150,200p src/api.mjs && grep -n x test/api.test.mjs";

// A real repository and a Claude transcript, driven through the same hooks and server handler a live turn uses.
function turn(t, { setup = () => {}, afterCommit = () => {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hstack-shell-tree-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "hstack-shell-tree-out-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@e.com");
  git("config", "user.name", "t");
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node --test" } }));
  writeFileSync(join(root, "src/api.mjs"), "export const x = 1;\n");
  writeFileSync(join(root, "test/api.test.mjs"), "import 'node:test';\n");
  setup(root);
  git("add", ".");
  git("commit", "-qm", "init");
  afterCommit(root);
  const dataDir = join(outside, "data");
  const transcriptPath = join(outside, `${sessionId}.jsonl`);
  const append = (...rows) => appendFileSync(transcriptPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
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
  const call = (name, input, { effect = () => {}, afterPost = () => {}, post = "PostToolUse", result = "ok", response = { stdout: result } } = {}) => {
    const id = `toolu_${String(seq += 1).padStart(4, "0")}`;
    append({ type: "assistant", sessionId, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
    hook("PreToolUse", { tool_name: name, tool_input: input, tool_use_id: id });
    effect();
    if (post && name === "Bash") hook(post, { tool_name: name, tool_input: input, tool_use_id: id, tool_response: response });
    afterPost();
    append({ type: "user", sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result }] } });
    return id;
  };
  const edit = (path, content) => call("Write", { file_path: join(root, path), content }, { effect: () => writeFileSync(join(root, path), content), result: "File updated" });
  const bash = (command, options) => call("Bash", { command, ...options?.input }, options);
  const handle = createMcpServerHandler({ dataDir });
  // The gate tool's own PreToolUse hook issues the session context the server redeems, as in a live Claude turn.
  const verify = async (modified = ["src/api.mjs"]) => {
    const args = { modified_files: modified, inspected_files: [], verification_runs: [{ command: testCommand, outcome: "pass" }],
      unverified_scope: [], self_assessment: "x를 2로 바꾸고 테스트를 실행해 통과를 확인했습니다." };
    const issued = hook("PreToolUse", { tool_name: "mcp__plugin_hstack_gate__verify_completion", tool_input: args, tool_use_id: `toolu_gate_${seq += 1}` });
    const response = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "verify_completion", arguments: issued.hookSpecificOutput.updatedInput } });
    return response.result.content[0].text;
  };
  return { root, outside, dataDir, edit, bash, verify, records: () => readShellTreeRecords(dataDir, sessionId) };
}
const passes = (text) => assert.match(text, /^\[완료 검증 통과\]/, text);
// The R2 line: no verification ran after the last code change.
const rejectsStale = (text, label) => assert.match(text, /^\[검증 반려\][\s\S]*마지막 코드 수정 이후에 실행된 검증 명령 기록이 없습니다/, label);

test("a read-only pipeline after the test run does not make the verification stale", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  r.bash(validateCommand);
  passes(await r.verify());
});

test("a read-only sed and grep chain after the test run does not make the verification stale", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  r.bash(sedGrepCommand);
  r.bash("node --input-type=module -e 'import(\"./src/api.mjs\").then((m) => console.log(m.x))' && git status --short");
  passes(await r.verify());
});

test("a failed read-only command after the test run is measured through PostToolUseFailure", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  r.bash(sedGrepCommand, { post: "PostToolUseFailure", result: "Exit code 1" });
  passes(await r.verify());
});

test("a command that writes only outside the repository after the test run keeps the verification", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  const log = join(r.outside, "fast.log");
  r.bash(`git log --oneline | tee ${log}`, { effect: () => writeFileSync(log, "abc init\n") });
  r.bash(`cat > ${join(r.outside, "note.txt")} <<'EOF'\nnote\nEOF`, { effect: () => writeFileSync(join(r.outside, "note.txt"), "note\n") });
  passes(await r.verify());
});

test("a shell command that edits a tracked code file after the test run still rejects", async (t) => {
  for (const command of ["sed -i 's/2/3/' src/api.mjs", "node -e \"fs.writeFileSync('src/api.mjs', 'export const x = 3;\\n')\""]) {
    const r = turn(t);
    r.edit("src/api.mjs", "export const x = 2;\n");
    r.bash(testCommand);
    r.bash(command, { effect: () => writeFileSync(join(r.root, "src/api.mjs"), "export const x = 3;\n") });
    rejectsStale(await r.verify(), command);
  }
});

test("a shell command that edits another tracked file the tool never wrote still rejects", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  r.bash("sed -i 's/node:test/node:assert/' test/api.test.mjs", { effect: () => writeFileSync(join(r.root, "test/api.test.mjs"), "import 'node:assert';\n") });
  rejectsStale(await r.verify());
});

test("an unmeasured command after the test run still rejects as before", async (t) => {
  const cases = [
    ["no PostToolUse record", (r) => r.bash(validateCommand, { post: null })],
    ["background run", (r) => r.bash(validateCommand, { input: { run_in_background: true } })],
    ["shell background operator", (r) => r.bash(`${sedGrepCommand} & wait`)],
    ["nohup child", (r) => r.bash("nohup sh -c 'sleep 1; date' > /dev/null")],
  ];
  for (const [label, run] of cases) {
    const r = turn(t);
    r.edit("src/api.mjs", "export const x = 2;\n");
    r.bash(testCommand);
    run(r);
    rejectsStale(await r.verify(), label);
  }
});

test("a call the user sends to the background stays unmeasured, so its later write still rejects", async (t) => {
  for (const response of [{ stdout: "", backgroundTaskId: "bg_1" }, { stdout: "", backgroundedByUser: true }]) {
    const r = turn(t);
    r.bash("git status --short");
    r.edit("src/api.mjs", "export const x = 2;\n");
    r.bash(testCommand);
    // Claude Code fires PostToolUse when the user presses Ctrl+B, before the command has written anything.
    const id = r.bash("./fix.sh", { response, afterPost: () => writeFileSync(join(r.root, "src/api.mjs"), "export const x = 3;\n") });
    assert.deepEqual(r.records().filter((record) => record.id === id).map((record) => [record.phase, record.tree === null]),
      [["before", false], ["after", true]], JSON.stringify(response));
    rejectsStale(await r.verify(), JSON.stringify(response));
  }
});

test("only non-read-only foreground shell calls of a repository are measured, once before and once after", (t) => {
  const r = turn(t);
  r.bash("git status --short");
  assert.deepEqual(r.records(), [], "strictly read-only");
  r.bash(testCommand, { input: { run_in_background: true } });
  assert.deepEqual(r.records(), [], "background");
  const id = r.bash(validateCommand);
  const rows = r.records();
  assert.deepEqual(rows.map((row) => [row.id, row.phase, row.root]), [[id, "before", r.root], [id, "after", r.root]]);
  assert.match(rows[0].tree, /^[0-9a-f]{40,64}$/);
  assert.equal(rows[0].tree, rows[1].tree);
  assert.equal(rows[0].head, rows[1].head);
});

test("an Agy shell call is measured by toolCall.id through PreToolUse and PostToolUse", (t) => {
  const r = turn(t);
  const options = { dataDir: r.dataDir, ledger: { transcriptAvailable: true, sessionRole: "main", turnStartStepIndex: 0 }, governanceConfig: { autonomyMode: "off" } };
  const payload = (event, id, args) => JSON.stringify({ hookEventName: event, conversationId: sessionId, cwd: r.root, toolCall: { id, name: "run_command", args } });
  handlePreToolGate(payload("PreToolUse", "agy-1", { CommandLine: sedGrepCommand }), options);
  handlePostToolUse(payload("PostToolUse", "agy-1", { CommandLine: sedGrepCommand }), { dataDir: r.dataDir });
  handlePreToolGate(payload("PreToolUse", "agy-2", { CommandLine: sedGrepCommand, Wait: false }), options);
  handlePostToolUse(payload("PostToolUse", "agy-2", { CommandLine: sedGrepCommand, Wait: false }), { dataDir: r.dataDir });
  handlePreToolGate(payload("PreToolUse", "agy-3", { CommandLine: sedGrepCommand }), { ...options, ledger: { ...options.ledger, sessionRole: "worker" } });
  assert.deepEqual(r.records().map((row) => [row.id, row.phase]), [["agy-1", "before"], ["agy-1", "after"]]);
});

test("a command that names the measurement records cannot forge its own unchanged result", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  const file = join(r.dataDir, "shell-trees", `${sessionId}.jsonl`);
  const command = `sed -i 's/2/3/' src/api.mjs; tail -n1 ${file} | sed 's/"before"/"after"/' >> ${file}`;
  const id = r.bash(command, { effect: () => execFileSync("bash", ["-c", command], { cwd: r.root }) });
  assert.deepEqual(r.records().filter((row) => row.id === id), []);
  rejectsStale(await r.verify());
});

test("a command that mentions the record directory or the plugin data directory is left unmeasured", (t) => {
  const r = turn(t);
  r.bash(`node -e 0 ${r.dataDir}`);
  r.bash("cd .. && node -e 0 data/shell-trees/x.jsonl");
  assert.deepEqual(r.records(), []);
  r.bash("node -e 0");
  assert.equal(r.records().length, 2, "control: the same command without the mention is measured");
});

const repository = (dir) => {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@e.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "lib.mjs"), "export const y = 1;\n");
  git("add", ".");
  git("commit", "-qm", "sub");
};
const submodule = (root) => {
  const upstream = realpathSync(mkdtempSync(join(tmpdir(), "hstack-shell-tree-up-")));
  repository(upstream);
  execFileSync("git", ["-C", root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream, "sub"], { stdio: "ignore" });
  rmSync(upstream, { recursive: true, force: true });
};
// A change inside a repository the outer tree records only as a commit pointer is invisible to the measurement.
const editsInsideSub = async (t, options, modified) => {
  const r = turn(t, options);
  r.bash("git status --short");
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  const command = "sed -i 's/1/9/' sub/lib.mjs";
  const id = r.bash(command, { effect: () => execSync(command, { cwd: r.root }) });
  rejectsStale(await r.verify(modified));
  assert.deepEqual(r.records().filter((row) => row.id === id), [], "a tree with a nested repository is not measured");
};

test("a shell edit inside a submodule after the test run still rejects", async (t) => {
  await editsInsideSub(t, { setup: submodule }, ["src/api.mjs", "sub"]);
});

test("a shell edit inside an untracked nested repository after the test run still rejects", async (t) => {
  await editsInsideSub(t, { afterCommit: (root) => repository(join(root, "sub")) });
});

test("an in-place shell edit of an assume-unchanged or skip-worktree file after the test run still rejects", async (t) => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const r = turn(t, { afterCommit: (root) => execFileSync("git", ["-C", root, "update-index", flag, "test/api.test.mjs"]) });
    r.edit("src/api.mjs", "export const x = 2;\n");
    r.bash(testCommand);
    const command = "sed -i 's/node:test/node:assert/' test/api.test.mjs";
    const id = r.bash(command, { effect: () => execSync(command, { cwd: r.root }) });
    const [before, after] = r.records().filter((row) => row.id === id);
    assert.notEqual(after.tree, before.tree, flag);
    rejectsStale(await r.verify(), flag);
  }
});

test("a command that reaches the measurement records through a glob cannot forge its own unchanged result", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  const command = `sed -i 's/2/3/' src/api.mjs; for f in ${r.outside}/d*/shell-t*/*.jsonl; do tail -n1 "$f" | sed 's/"before"/"after"/' >> "$f"; done`;
  assert.ok(!command.includes("shell-trees") && !command.includes(r.dataDir));
  const id = r.bash(command, { effect: () => execFileSync("bash", ["-c", command], { cwd: r.root }) });
  rejectsStale(await r.verify());
  assert.deepEqual(r.records().filter((row) => row.id === id).map((row) => row.phase), ["before", "after", "after"]);
});

// The gate's own git status still lists a tracked file that an ignore rule matches, so the measurement must see it change.
test("a shell edit of a tracked file that an ignore rule matches after the test run still rejects", async (t) => {
  const rules = {
    ".gitignore": (root) => writeFileSync(join(root, ".gitignore"), "dist/\n"),
    ".git/info/exclude": (root) => writeFileSync(join(root, ".git/info/exclude"), "dist/\n"),
  };
  for (const [label, ignore] of Object.entries(rules)) {
    const r = turn(t, {
      setup: (root) => { mkdirSync(join(root, "dist")); writeFileSync(join(root, "dist/b.js"), "export const b = 1;\n"); },
      afterCommit: ignore,
    });
    const first = "sed -i 's/1/2/' src/api.mjs";
    r.bash(first, { effect: () => execSync(first, { cwd: r.root }) });
    r.bash(testCommand);
    const command = "sed -i 's/1/9/' dist/b.js";
    const id = r.bash(command, { effect: () => execSync(command, { cwd: r.root }) });
    rejectsStale(await r.verify(["src/api.mjs", "dist/b.js"]), label);
    const [before, after] = r.records().filter((row) => row.id === id);
    assert.notEqual(after.tree, before.tree, label);
  }
});

test("a forged after line cannot stand when the command makes the after-measurement fail", async (t) => {
  const r = turn(t);
  r.edit("src/api.mjs", "export const x = 2;\n");
  r.bash(testCommand);
  const command = `sed -i 's/2/3/' src/api.mjs; for f in ${r.outside}/d*/shell-t*/*.jsonl; do tail -n1 "$f" | sed 's/"before"/"after"/' >> "$f"; done; git init -q zz`;
  assert.ok(!command.includes("shell-trees") && !command.includes(r.dataDir));
  const id = r.bash(command, { effect: () => execFileSync("bash", ["-c", command], { cwd: r.root }) });
  // Stands for a detached child of the command removing the repository once the hook has run; left in place, the gate rejects on it anyway.
  rmSync(join(r.root, "zz"), { recursive: true });
  rejectsStale(await r.verify());
  const rows = r.records().filter((row) => row.id === id);
  assert.deepEqual(rows.map((row) => [row.phase, typeof row.tree]), [["before", "string"], ["after", "string"], ["after", "object"]]);
  assert.equal(rows[2].tree, null);
  assert.equal(rows[2].head, null);
  assert.ok(!unchangedShellCallIds(r.dataDir, sessionId, r.root).has(id));
});

test("a call whose after-measurement failed is recorded with a null tree and stays unmeasured", (t) => {
  const r = turn(t);
  const control = r.bash("node -e 0");
  const id = r.bash("git init -q zz", { effect: () => execFileSync("git", ["init", "-q", "zz"], { cwd: r.root }) });
  assert.deepEqual(r.records().filter((row) => row.id === id).map((row) => [row.phase, row.tree === null, row.head]), [["before", false, r.records()[0].head], ["after", true, null]]);
  const unchanged = unchangedShellCallIds(r.dataDir, sessionId, r.root);
  assert.ok(unchanged.has(control), "control: a measured unchanged call");
  assert.ok(!unchanged.has(id));
});
