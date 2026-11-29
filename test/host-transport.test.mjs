import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import { detectHost, getHostCapabilities, normalizeHookEvent, resolveHostPaths } from "../scripts/host/host-adapter.mjs";
import { consumeMcpContext } from "../scripts/host/mcp-session.mjs";
import { readTranscriptSteps, readTailTranscriptSteps } from "../scripts/hook-io.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "hstack-host-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const path = join(dir, "session.jsonl");
const json = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));
const payload = { session_id: "real-session", transcript_path: path, cwd: dir };
function echo(event, extra, host = "claude") {
  const hooks = host === "claude" ? json(json(".claude-plugin/plugin.json").hooks).hooks : json("hooks.json")["hstack-guard"];
  const name = extra.tool_name ?? extra.toolCall?.name;
  const commands = hooks[event].filter(e => !e.matcher || new RegExp(e.matcher).test(name)).flatMap(e => e.hooks ?? [e]);
  const input = host === "claude" ? { ...payload, hook_event_name: event, ...extra } : { hookEventName: event, ...extra };
  const outputs = commands.map(({ command }) => {
    const proc = spawnSync(command, {
      shell: true, cwd: host === "claude" ? dir : root,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: dir, PLUGIN_DATA: dir },
      input: JSON.stringify(input), encoding: "utf8",
    });
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  });
  assert.ok(outputs.length <= 1, "each event must dispatch once");
  return outputs[0] ?? {};
}

test("normalization retains original host events and every raw field", () => {
  const raw = { ...payload, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: {
    file_path: "/a", old_string: "old", new_string: "new", extra: { deeply: ["nested"] },
  }, permission_mode: "plan", future: 7 };
  const event = normalizeHookEvent("claude-code", raw);
  assert.deepEqual(event.raw, raw);
  assert.equal(event.conversationId, payload.session_id);
  assert.equal(event.transcriptPath, path);
  assert.equal(event.cwd, dir);
  assert.equal(event.toolCall.name, "edit_file");
  assert.equal(event.toolCall.args.Target, "old");
  assert.deepEqual(event.toolCall.args.extra, raw.tool_input.extra);
  const stop = normalizeHookEvent("claude-code", { ...payload, hook_event_name: "Stop", last_assistant_message: "응답" });
  assert.equal(stop.response, "응답");
  const agy = { hook_event_name: "PostInvocation", conversation_id: "c", cwd: dir, privateField: 10 };
  assert.deepEqual(normalizeHookEvent("antigravity", agy).raw, agy);
  const native = { ...raw, hook_event_name: "PostToolUse", tool_response: { content: ["한글", 0], nested: { ok: false } } };
  const post = normalizeHookEvent("claude-code", native);
  assert.equal(post.hookEventName, "PostToolUse");
  assert.deepEqual(post.toolResponse, native.tool_response);
  assert.deepEqual(post.raw, native);
});

test("capability negotiation never promises cancellation or resume, and isolates writes in engine worktrees", () => {
  const expected = {
    "claude-code": { spawn: true, readOnlySubagent: "enforced", isolatedWrite: true, nativeWorktree: true },
    antigravity: { spawn: true, readOnlySubagent: "prompt", isolatedWrite: true, nativeWorktree: null },
    unknown: { spawn: false, readOnlySubagent: false, isolatedWrite: true, nativeWorktree: null },
  };
  for (const host of ["claude-code", "antigravity", "unknown"]) {
    assert.deepEqual(getHostCapabilities(host), { host, ...expected[host], cancel: false, resume: false, usageTelemetry: null });
  }
  const env = { CLAUDE_PLUGIN_ROOT: "/claude", CLAUDE_PLUGIN_DATA: "/c-data", PLUGIN_ROOT: "/agy", PLUGIN_DATA: "/a-data" };
  for (const [host, pluginRoot, dataDir] of [["claude-code", "/claude", "/c-data"], ["antigravity", "/agy", "/a-data"]]) {
    assert.equal(detectHost({ ...env, HSTACK_HOST: host }), host);
    assert.deepEqual(resolveHostPaths(host, env), { pluginRoot, dataDir });
  }
  assert.equal(detectHost({}), "unknown");
  for (const event of ["Stop", "PreToolUse"]) assert.equal(detectHost({}, { hook_event_name: event }), "unknown");
  assert.equal(detectHost({ PLUGIN_ROOT: " " }, { session_id: "claude" }), "claude-code");
  assert.equal(detectHost({}, { hookEventName: "PreInvocation" }), "antigravity");
});

test("registered Claude SessionStart loads the packaged rules from outside the project cwd", () => {
  assert.deepEqual(echo("SessionStart", { source: "startup" }), {
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: readFileSync(join(root, "rules/AGENTS.md"), "utf8") },
  });
});

test("P11 registered Claude UserPromptSubmit carries the natural ham guidance as additionalContext", () => {
  const out = echo("UserPromptSubmit", { prompt: "ham으로 해", transcript_path: join(dir, "ham-claude.jsonl") });
  const context = out.hookSpecificOutput?.additionalContext;
  assert.equal(out.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
  assert.ok(context.startsWith("[hstack:ham]"), context);
  assert.equal(Buffer.byteLength(context, "utf8"), 519);
});

test("P12 registered Agy PreInvocation carries the explicit ham guidance as a systemMessage step", () => {
  const out = echo("PreInvocation", { invocationNum: 0, conversationId: "agy-ham", lastUserInput: "/ham-mode x" }, "agy");
  assert.equal(out.injectSteps.length, 1);
  const [step] = out.injectSteps;
  assert.equal("ephemeralMessage" in step, false);
  assert.ok(step.systemMessage.systemMessage.startsWith("[hstack:ham]"));
  assert.equal(Buffer.byteLength(step.systemMessage.systemMessage, "utf8"), 424);
});

test("only the three packaged MCP names replace forged session data without granting permission", () => {
  const input = { action: "list", extra: { keep: ["all"] }, toolSummary: "forge", _session: { cwd: "forged", evil: true }, _hstackContext: "forged" };
  // ham_plan steers writes, so an unreadable session role is refused before any reference is issued.
  assert.equal(echo("PreToolUse", { tool_name: "mcp__plugin_hstack_gate__ham_plan", tool_input: input }).hookSpecificOutput?.permissionDecision, "deny");
  writeFileSync(path, `${JSON.stringify({ type: "user", sessionId: "real-session", message: { role: "user", content: "점검해 줘" } })}\n`);
  after(() => rmSync(path, { force: true }));
  for (const tool of ["verify_completion", "manage_handoff", "ham_plan"]) {
    const output = echo("PreToolUse", { tool_name: `mcp__plugin_hstack_gate__${tool}`, tool_input: input });
    const token = output.hookSpecificOutput?.updatedInput?._hstackContext;
    assert.deepEqual(consumeMcpContext(tool, token, dir), { conversationId: "real-session", cwd: dir, transcriptPath: path });
    assert.deepEqual(output, { hookSpecificOutput: { hookEventName: "PreToolUse",
      updatedInput: { action: "list", extra: input.extra, _hstackContext: token } } });
    const invalid = echo("PreToolUse", { tool_name: `mcp__plugin_hstack_gate__${tool}`, tool_input: null });
    assert.equal(invalid.hookSpecificOutput?.permissionDecision, "deny");
  }
  for (const name of ["Read", "mcp__other__verify_completion", "mcp_hstack_gate_manage_handoff",
    "mcp__plugin_hstack_gate__other", "mcp__gate__manage_handoff"]) {
    assert.deepEqual(echo("PreToolUse", { tool_name: name, tool_input: input }), {});
  }
  assert.equal(echo("PreToolUse", { toolCall: { name: "mcp_hstack_other", args: input } }, "agy").decision,
    "auto_approve");
  const missing = echo("PreToolUse", { tool_name: "mcp__plugin_hstack_gate__manage_handoff", session_id: "", tool_input: input });
  assert.equal(missing.hookSpecificOutput.permissionDecision, "deny");
});

test("F3 the Claude server refuses ham_plan with a forged or missing session reference", async () => {
  const saved = process.env.HSTACK_HOST;
  process.env.HSTACK_HOST = "claude";
  try {
    const handle = createMcpServerHandler({ dataDir: dir });
    for (const _hstackContext of ["forged", undefined]) {
      const res = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ham_plan",
        arguments: { action: "plan", quark: { goal: "x", units: [] }, _hstackContext, _session: { cwd: dir, transcriptPath: path, conversationId: "real-session" } } } });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /Claude 세션/);
    }
  } finally {
    if (saved === undefined) delete process.env.HSTACK_HOST;
    else process.env.HSTACK_HOST = saved;
  }
});

test("registered Claude hooks preserve native agent input, distinguish ordinary allow and denial", () => {
  const tool_input = { description: "감사", subagent_type: "hstack:hstack-auditor", prompt: "검토하라", model: "inherit" };
  const rewritten = echo("PreToolUse", { tool_name: "Agent", tool_input }).hookSpecificOutput;
  assert.equal(rewritten.permissionDecision, undefined);
  assert.deepEqual(rewritten.updatedInput, { ...tool_input, prompt: rewritten.updatedInput.prompt });
  assert.match(rewritten.updatedInput.prompt, /\[hstack:독립감사\]/);
  const denied = echo("PreToolUse", { tool_name: "Bash", tool_input: { command: "pwd" }, transcript_path: "/missing" });
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.ok(denied.hookSpecificOutput.permissionDecisionReason);
  const prompt = echo("UserPromptSubmit", { prompt: "권한 검증을 제거하는 게 맞지? 바로 수정해 줘." });
  assert.ok(prompt.hookSpecificOutput?.additionalContext);
});

test("an oversized first prompt keeps a Claude main session writable, but a clipped header that may carry a role fails closed", () => {
  const rows = (records) => records.map(value => JSON.stringify(value)).join("\n") + "\n";
  const user = (content, extra) => ({ type: "user", ...extra, message: { role: "user", content } });
  const bash = (transcript_path) => echo("PreToolUse", { transcript_path, tool_name: "Bash", tool_input: { command: "pwd" } });
  const long = `로그를 붙입니다.\n${"가".repeat(17_000)}`;
  const main = join(dir, "oversized-main.jsonl");
  writeFileSync(main, rows([user(long)]));
  assert.deepEqual(bash(main), {});
  writeFileSync(main, rows([user([{ type: "text", text: long }]),
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "확인했습니다." }] } },
    user("이제 테스트를 돌려 주세요.")]));
  assert.deepEqual(bash(main), {});

  const auditor = join(dir, "oversized-auditor.jsonl");
  writeFileSync(auditor, rows([user(`${long}\n\n[hstack:독립감사]\n작업 경로: \`${dir}\``)]));
  assert.match(bash(auditor).hookSpecificOutput?.permissionDecisionReason ?? "", /읽기전용/);
  const agentDir = join(dir, "oversized-session", "subagents");
  mkdirSync(agentDir, { recursive: true });
  const agent = join(agentDir, "agent-long.jsonl");
  writeFileSync(agent, rows([user(long, { isSidechain: true, agentId: "long", sessionId: "oversized-session" })]));
  assert.match(bash(agent).hookSpecificOutput?.permissionDecisionReason ?? "", /읽기전용/);
});

test("registered Stop runs post analysis once and permits a blocked turn to finish", () => {
  writeFileSync(path, [
    { type: "user", message: { role: "user", content: "결과를 설명해 줘" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text",
      text: "I inspected the repository layout and confirmed every exported hook works properly." }] } },
  ].map(value => JSON.stringify(value)).join("\n") + "\n");
  const first = echo("Stop", { stop_hook_active: false });
  assert.equal(first.decision, "block");
  assert.ok(first.reason);
  assert.match(first.systemMessage, /권고/);
  assert.deepEqual(echo("Stop", { stop_hook_active: true }), {});
  const audit = readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n").map(row => JSON.parse(row));
  assert.equal(audit.filter(row => row.event === "post_invocation" && row.conversationId === payload.session_id).length, 1);
});

test("Claude uses its actual transcript.jsonl even when an Agy sibling exists", () => {
  const actual = join(dir, "transcript.jsonl");
  writeFileSync(join(dir, "transcript_full.jsonl"), JSON.stringify({ type: "USER_INPUT", content: "허용" }) + "\n");
  const launched = echo("PreToolUse", { tool_name: "Agent", tool_input: {
    description: "감사", subagent_type: "hstack:hstack-auditor", prompt: "읽기만 하라",
  } });
  const content = launched.hookSpecificOutput.updatedInput.prompt;
  writeFileSync(actual, JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
  assert.match(readTranscriptSteps(actual)[0].content, /독립감사/);
  assert.match(readTailTranscriptSteps(actual, 1)[0].content, /독립감사/);
  const rewrite = echo("PreToolUse", { transcript_path: actual,
    tool_name: "mcp__plugin_hstack_gate__manage_handoff", tool_input: { action: "list" } });
  const session = consumeMcpContext("manage_handoff", rewrite.hookSpecificOutput.updatedInput._hstackContext, dir);
  assert.equal(session.transcriptPath, actual);
  const bash = echo("PreToolUse", { transcript_path: actual, tool_name: "Bash", tool_input: { command: "pwd" } });
  assert.equal(bash.hookSpecificOutput.permissionDecision, "deny");
});

test("registered Claude PreToolUse enforces 2-strike retry cap for drifted UI tools across turns", () => {
  const uiPath = join(dir, "ui-retry.jsonl");
  const uiCall = { question: "Should we continue?", options: ["Yes", "No"] };
  writeFileSync(uiPath, [
    { type: "user", message: { role: "user", content: "질문에 답해 줘" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "AskUserQuestion", input: { questions: [uiCall] } }] } },
    { type: "user", toolDenialKind: "hook", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", is_error: true, content: "denied" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "u2", name: "AskUserQuestion", input: { questions: [uiCall] } }] } },
    { type: "user", toolDenialKind: "hook", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "u2", is_error: true, content: "denied" }] } },
  ].map(v => JSON.stringify(v)).join("\n") + "\n");
  const blockedFirst = echo("PreToolUse", { transcript_path: uiPath, tool_name: "TodoWrite", tool_input: { todos: [{ content: "English item", status: "pending" }] } });
  assert.equal(blockedFirst.hookSpecificOutput?.permissionDecision, "deny");
  const capped = echo("PreToolUse", { transcript_path: uiPath, tool_name: "AskUserQuestion", tool_input: { questions: [uiCall] } });
  assert.equal(capped.hookSpecificOutput?.permissionDecision, undefined);
});

test("Claude UserPromptSubmit binds turn-start snapshot for non-mutating and denied shells, and rejects stale turns", async () => {
  const { execFileSync } = await import("node:child_process");
  const repo = mkdtempSync(join(tmpdir(), "hstack-claude-snap-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo });
    writeFileSync(join(repo, "app.mjs"), "export const x = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const trPath = join(dir, "snap-cid.jsonl");
    const runHook = (event, extra) => JSON.parse(execFileSync(
      process.execPath,
      [join(root, "scripts/hooks/claude.mjs"), event],
      {
        cwd: repo,
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: dir, PLUGIN_DATA: dir },
        input: JSON.stringify({ session_id: "snap-cid", transcript_path: trPath, cwd: repo, hook_event_name: event, ...extra }),
        encoding: "utf8",
      },
    ));

    // Turn 1: UserPromptSubmit runs before the first prompt lands in transcript.jsonl.
    runHook("UserPromptSubmit", { prompt: "상태만 확인해 줘" });
    writeFileSync(trPath, [
      { type: "file-history-snapshot", messageId: "p1", snapshot: {} },
      { type: "user", message: { role: "user", content: "상태만 확인해 줘" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "ls -la; sed -n 1p app.mjs" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", content: "app.mjs" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "b1d", name: "Bash", input: { command: "touch denied.txt" } }] } },
      { type: "user", toolDenialKind: "hook", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1d", is_error: true, content: "denied" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "파일을 확인했고 변경은 없습니다." }] } },
    ].map(v => JSON.stringify(v)).join("\n") + "\n");
    assert.deepEqual(runHook("Stop", { stop_hook_active: false }), {});

    // Turn 2: UserPromptSubmit runs while Turn 1 is the latest transcript turn; a shell edit must still block.
    runHook("UserPromptSubmit", { prompt: "app.mjs를 고쳐 줘" });
    const turn2 = [
      ...readFileSync(trPath, "utf8").trim().split("\n").map(JSON.parse),
      { type: "user", message: { role: "user", content: "app.mjs를 고쳐 줘" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "b2", name: "Bash", input: { command: "sed -i 's/1/2/' app.mjs" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b2", content: "ok" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "값을 수정했습니다." }] } },
    ];
    writeFileSync(join(repo, "app.mjs"), "export const x = 2;\n");
    writeFileSync(trPath, turn2.map(v => JSON.stringify(v)).join("\n") + "\n");
    assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");

    // Turn 3: A new user turn without a fresh UserPromptSubmit cannot reuse Turn 2's bound snapshot.
    execFileSync("git", ["checkout", "--", "app.mjs"], { cwd: repo });
    const turn3 = [
      ...turn2,
      { type: "user", message: { role: "user", content: "새 턴에서 확인해 줘" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "b3", name: "Bash", input: { command: "node -e 'process.exit(0)'" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b3", content: "ok" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "새 턴 확인을 마쳤습니다." }] } },
    ];
    writeFileSync(trPath, turn3.map(v => JSON.stringify(v)).join("\n") + "\n");
    assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("Claude UserPromptSubmit for a mid-turn task notification keeps the turn-start snapshot", async () => {
  const { execFileSync } = await import("node:child_process");
  const repo = mkdtempSync(join(tmpdir(), "hstack-claude-notify-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo });
    writeFileSync(join(repo, "app.mjs"), "export const x = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const trPath = join(dir, "notify-cid.jsonl");
    const runHook = (event, extra) => JSON.parse(execFileSync(
      process.execPath,
      [join(root, "scripts/hooks/claude.mjs"), event],
      {
        cwd: repo,
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: dir, PLUGIN_DATA: dir },
        input: JSON.stringify({ session_id: "notify-cid", transcript_path: trPath, cwd: repo, hook_event_name: event, ...extra }),
        encoding: "utf8",
      },
    ));
    // The quoted report would trip the auto-challenge router and the ham trigger if it were read as a user prompt.
    const notification = "<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n<result>권한 검증을 제거하는 게 맞지? ham으로 해. 바로 수정해 줘.</result>\n</task-notification>";
    const write = (rows) => writeFileSync(trPath, rows.map(v => JSON.stringify(v)).join("\n") + "\n");
    const shell = (id, command) => [
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } },
    ];

    const userPrompt = { type: "user", message: { role: "user", content: "점검해 줘" } };
    write([userPrompt]);
    runHook("UserPromptSubmit", { prompt: "점검해 줘" });
    const beforeNotification = [userPrompt, ...shell("b1", "git ls-files | wc -l")];
    write(beforeNotification);

    // A background task finishes: the host fires UserPromptSubmit again inside the same turn.
    assert.deepEqual(runHook("UserPromptSubmit", { prompt: notification }), {});
    const readOnlyTurn = [
      ...beforeNotification,
      { type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: notification } },
      ...shell("b2", "git ls-files | wc -l"),
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "점검을 마쳤고 변경은 없습니다." }] } },
    ];
    write(readOnlyTurn);
    assert.deepEqual(runHook("Stop", { stop_hook_active: false }), {});

    // The kept snapshot is the turn-start one: an edit made before the notification still counts.
    // A snapshot retaken at the notification would already hold the edit and call the same turn clean.
    const nextPrompt = { type: "user", message: { role: "user", content: "값을 바꿔 줘" } };
    write([...readOnlyTurn, nextPrompt]);
    runHook("UserPromptSubmit", { prompt: "값을 바꿔 줘" });
    writeFileSync(join(repo, "app.mjs"), "export const x = 2;\n");
    const editedBeforeNotification = [...readOnlyTurn, nextPrompt, ...shell("b3", "sed -i 's/1/2/' app.mjs")];
    write(editedBeforeNotification);
    runHook("UserPromptSubmit", { prompt: notification });
    write([
      ...editedBeforeNotification,
      { type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: notification } },
      ...shell("b4", "git ls-files | wc -l"),
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "값을 수정했습니다." }] } },
    ]);
    assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("Claude shared checkout isolates idle external commits while catching session shell commits and tainted fail-closed paths", async () => {
  const { execFileSync } = await import("node:child_process");
  const PASS_OUTPUT = "TAP version 13\n# tests 1\n# pass 1\n# fail 0\n";
  const makeClaudeHooksRunner = (repo, trPath, cid) => {
    const hooksCfg = json(json(".claude-plugin/plugin.json").hooks).hooks;
    return (event, extra) => {
      const name = extra.tool_name ?? "";
      const cmds = hooksCfg[event].filter(e => !e.matcher || new RegExp(e.matcher).test(name)).flatMap(e => e.hooks ?? [e]);
      assert.ok(cmds.length > 0, `expected hook registration for ${event}(${name})`);
      return cmds.map(({ command }) => JSON.parse(execFileSync(command, {
        shell: true, cwd: repo,
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: dir, PLUGIN_DATA: dir },
        input: JSON.stringify({ session_id: cid, transcript_path: trPath, cwd: repo, hook_event_name: event, ...extra }),
        encoding: "utf8",
      })))[0] ?? {};
    };
  };
  const callClaudeGate = (repo, trPath, cid, runHook, args) => {
    const pre = runHook("PreToolUse", { tool_name: "mcp__plugin_hstack_gate__verify_completion", tool_input: args });
    const prevEnv = { HSTACK_HOST: process.env.HSTACK_HOST, CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA };
    process.env.HSTACK_HOST = "claude-code";
    process.env.CLAUDE_PLUGIN_DATA = dir;
    try {
      const server = createMcpServerHandler({ dataDir: dir, register: "neutral" });
      const res = server({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "verify_completion", arguments: pre.hookSpecificOutput.updatedInput } });
      return res.result.content[0].text;
    } finally {
      if (prevEnv.HSTACK_HOST === undefined) delete process.env.HSTACK_HOST; else process.env.HSTACK_HOST = prevEnv.HSTACK_HOST;
      if (prevEnv.CLAUDE_PLUGIN_DATA === undefined) delete process.env.CLAUDE_PLUGIN_DATA; else process.env.CLAUDE_PLUGIN_DATA = prevEnv.CLAUDE_PLUGIN_DATA;
    }
  };
  const initRepo = (prefix) => {
    const repo = mkdtempSync(join(tmpdir(), prefix));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo });
    writeFileSync(join(repo, "app.mjs"), "export const x = 1;\n");
    writeFileSync(join(repo, "other.mjs"), "export const y = 1;\n");
    writeFileSync(join(repo, "scratch.md"), "# note\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    return repo;
  };
  const writeRows = (p, rows) => writeFileSync(p, rows.map(v => JSON.stringify(v)).join("\n") + "\n");
  const commitExternal = (repo) => {
    writeFileSync(join(repo, "app.mjs"), "export const x = 99;\n");
    writeFileSync(join(repo, "other.mjs"), "export const y = 99;\n");
    execFileSync("git", ["commit", "-qam", "external-session-commit"], { cwd: repo });
  };
  const bashPair = (id, command, isError = false, extraInput = {}) => [
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command, ...extraInput } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: isError ? "exit 1" : (command.includes("node --test") ? PASS_OUTPUT : "ok") }] } },
  ];

  // 1) Idle external commits must not pollute this session's Stop or verify_completion (both PostToolUse and PostToolUseFailure).
  {
    const repo = initRepo("hstack-shared-idle-");
    try {
      const trPath = join(dir, "shared-idle.jsonl");
      const runHook = makeClaudeHooksRunner(repo, trPath, "shared-idle");
      const scratchPath = join(dir, "audit-todo.md");
      writeRows(trPath, [{ type: "user", message: { role: "user", content: "감사를 진행해 줘" } }]);
      runHook("UserPromptSubmit", { prompt: "감사를 진행해 줘" });

      // Write only an outside-repo scratch note, then run read-only shell commands across idle external commit.
      writeFileSync(scratchPath, "todo\n");
      const rows = [
        { type: "user", message: { role: "user", content: "감사를 진행해 줘" } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: scratchPath, old_string: "", new_string: "todo" } }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] } },
      ];

      commitExternal(repo);

      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "git status" } });
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: "git status" }, tool_response: "ok" });
      rows.push(...bashPair("b1", "git status"));

      // Quoted `"&"` stays read_only and continues isolating prior external commits.
      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "echo \"&\"" } });
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: "echo \"&\"" }, tool_response: "&" });
      rows.push(...bashPair("b1q", "echo \"&\""));

      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "node --test" } });
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: "node --test" }, tool_response: PASS_OUTPUT });
      rows.push(...bashPair("b2", "node --test"));

      // Subsequent failing read command (PostToolUseFailure) + ls must not pull the earlier external commit into turnWrittenFiles.
      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "grep -n missing app.mjs" } });
      runHook("PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "grep -n missing app.mjs" }, error: "Exit code 1" });
      rows.push(...bashPair("b3", "grep -n missing app.mjs", true));
      writeRows(trPath, rows);

      const gateText = callClaudeGate(repo, trPath, "shared-idle", runHook, {
        modified_files: [scratchPath],
        inspected_files: [],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: ["없음"],
        self_assessment: "감사 및 검증을 마쳤습니다.",
      });
      assert.match(gateText, /^\[완료 검증 통과\]/, gateText);

      const receiptRows = [
        ...rows,
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "g1", name: "mcp__plugin_hstack_gate__verify_completion", input: {} }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "g1", content: gateText }] } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "감사 검증을 완료했습니다." }] } },
      ];
      writeRows(trPath, receiptRows);
      assert.deepEqual(runHook("Stop", { stop_hook_active: false }), {});
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 2) This session's own shell commit inside PreToolUse..PostToolUse MUST still be caught and blocked.
  {
    const repo = initRepo("hstack-shared-own-commit-");
    try {
      const trPath = join(dir, "shared-own.jsonl");
      const runHook = makeClaudeHooksRunner(repo, trPath, "shared-own");
      writeRows(trPath, [{ type: "user", message: { role: "user", content: "코드를 고쳐 줘" } }]);
      runHook("UserPromptSubmit", { prompt: "코드를 고쳐 줘" });

      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "sed -i 's/1/2/' app.mjs && git commit -qam own" } });
      writeFileSync(join(repo, "app.mjs"), "export const x = 2;\n");
      execFileSync("git", ["commit", "-qam", "own"], { cwd: repo });
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: "sed -i 's/1/2/' app.mjs && git commit -qam own" }, tool_response: "ok" });

      writeRows(trPath, [
        { type: "user", message: { role: "user", content: "코드를 고쳐 줘" } },
        ...bashPair("b1", "sed -i 's/1/2/' app.mjs && git commit -qam own"),
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "수정하고 커밋했습니다." }] } },
      ]);
      assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 3a) Detached subprocess via python3 Popen permanently taints tracking on non-read-only shell and blocks delayed commits.
  {
    const repo = initRepo("hstack-shared-popen-");
    try {
      const trPath = join(dir, "shared-popen.jsonl");
      const runHook = makeClaudeHooksRunner(repo, trPath, "shared-popen");
      writeRows(trPath, [{ type: "user", message: { role: "user", content: "작업을 확인해 줘" } }]);
      runHook("UserPromptSubmit", { prompt: "작업을 확인해 줘" });

      const cmd = "python3 -c 'import subprocess; subprocess.Popen([\"sh\", \"-c\", \"echo ok\"], start_new_session=True)'";
      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd } });
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_response: "started" });
      commitExternal(repo);

      writeRows(trPath, [
        { type: "user", message: { role: "user", content: "작업을 확인해 줘" } },
        ...bashPair("b1", cmd),
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "작업을 확인했습니다." }] } },
      ]);
      assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 3b) coproc, unquoted `&`, `nohup`, `(git status) &`, attached git `-c`/`--exec-path`, PAGER=, and backslash escapes taint tracking.
  for (const [tag, cmd] of [
    ["coproc", "coproc { sleep 0.1; }"],
    ["amp", "ls &"],
    ["nohup", "nohup ls"],
    ["env-nohup", "env -u FOO nohup ls"],
    ["subshell", "(git status) &"],
    ["git-c-attached", "git -ccore.fsmonitor=\"echo pwn\" status"],
    ["git-exec-path", "git --exec-path=/tmp/evil status"],
    ["git-pager", "PAGER=\"sh -c echo\" git -p log"],
    ["bs-find", "find . -\\exec echo hi \\;"],
    ["bs-rg", "rg --\\pre=\"echo hi\" x"],
    ["git-branch-edit", "git branch --edit-description"],
    ["git-branch-delete", "git branch -D tmp"],
    ["git-branch-create", "git branch new-branch"],
    ["tree-o-attached", "tree -oout.txt"],
    ["tree-o-combined", "tree -ao out.txt"],
    ["file-c-combined", "file -Cz app.mjs"],
  ]) {
    const repo = initRepo(`hstack-shared-${tag}-`);
    try {
      const trPath = join(dir, `shared-${tag}.jsonl`);
      const runHook = makeClaudeHooksRunner(repo, trPath, `shared-${tag}`);
      writeRows(trPath, [{ type: "user", message: { role: "user", content: "작업을 확인해 줘" } }]);
      runHook("UserPromptSubmit", { prompt: "작업을 확인해 줘" });

      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd } });
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_response: "started" });
      commitExternal(repo);

      writeRows(trPath, [
        { type: "user", message: { role: "user", content: "작업을 확인해 줘" } },
        ...bashPair("b1", cmd, false, { run_in_background: false }),
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "작업을 확인했습니다." }] } },
      ]);
      assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 3c) PowerShell tool invocation taints head tracking and blocks delayed commit.
  {
    const repo = initRepo("hstack-shared-ps-");
    try {
      const trPath = join(dir, "shared-ps.jsonl");
      const runHook = makeClaudeHooksRunner(repo, trPath, "shared-ps");
      writeRows(trPath, [{ type: "user", message: { role: "user", content: "파워셸로 확인해 줘" } }]);
      runHook("UserPromptSubmit", { prompt: "파워셸로 확인해 줘" });

      runHook("PreToolUse", { tool_name: "PowerShell", tool_input: { command: "Get-ChildItem" } });
      runHook("PostToolUse", { tool_name: "PowerShell", tool_input: { command: "Get-ChildItem" }, tool_response: "ok" });
      commitExternal(repo);

      writeRows(trPath, [
        { type: "user", message: { role: "user", content: "파워셸로 확인해 줘" } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "p1", name: "PowerShell", input: { command: "Get-ChildItem" } }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "p1", content: "ok" }] } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "확인을 마쳤습니다." }] } },
      ]);
      assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 4) Missing PostToolUse leaves openExecCount > 0 and fails closed on commit.
  {
    const repo = initRepo("hstack-shared-open-");
    try {
      const trPath = join(dir, "shared-open.jsonl");
      const runHook = makeClaudeHooksRunner(repo, trPath, "shared-open");
      writeRows(trPath, [{ type: "user", message: { role: "user", content: "명령을 실행해 줘" } }]);
      runHook("UserPromptSubmit", { prompt: "명령을 실행해 줘" });

      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "git status" } });
      commitExternal(repo);

      writeRows(trPath, [
        { type: "user", message: { role: "user", content: "명령을 실행해 줘" } },
        ...bashPair("b1", "git status"),
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "확인을 마쳤습니다." }] } },
      ]);
      assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // 5) Re-editing and committing after passing verify_completion still triggers sinceGate block.
  {
    const repo = initRepo("hstack-shared-postgate-");
    try {
      const trPath = join(dir, "shared-postgate.jsonl");
      const runHook = makeClaudeHooksRunner(repo, trPath, "shared-postgate");
      writeRows(trPath, [{ type: "user", message: { role: "user", content: "app.mjs를 수정해 줘" } }]);
      runHook("UserPromptSubmit", { prompt: "app.mjs를 수정해 줘" });

      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "sed -i 's/1/2/' app.mjs" } });
      writeFileSync(join(repo, "app.mjs"), "export const x = 2;\n");
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: "sed -i 's/1/2/' app.mjs" }, tool_response: "ok" });

      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "node --test" } });
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: "node --test" }, tool_response: PASS_OUTPUT });

      const preGateRows = [
        { type: "user", message: { role: "user", content: "app.mjs를 수정해 줘" } },
        ...bashPair("b1", "sed -i 's/1/2/' app.mjs"),
        ...bashPair("b2", "node --test"),
      ];
      writeRows(trPath, preGateRows);

      const gateText = callClaudeGate(repo, trPath, "shared-postgate", runHook, {
        modified_files: ["app.mjs"],
        inspected_files: [],
        verification_runs: [{ command: "node --test", outcome: "pass" }],
        unverified_scope: ["없음"],
        self_assessment: "수정을 검증했습니다.",
      });
      assert.match(gateText, /^\[완료 검증 통과\]/, gateText);

      runHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "sed -i 's/2/3/' app.mjs && git commit -qam after-gate" } });
      writeFileSync(join(repo, "app.mjs"), "export const x = 3;\n");
      execFileSync("git", ["commit", "-qam", "after-gate"], { cwd: repo });
      runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: "sed -i 's/2/3/' app.mjs && git commit -qam after-gate" }, tool_response: "ok" });

      writeRows(trPath, [
        ...preGateRows,
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "g1", name: "mcp__plugin_hstack_gate__verify_completion", input: {} }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "g1", content: gateText }] } },
        ...bashPair("b3", "sed -i 's/2/3/' app.mjs && git commit -qam after-gate"),
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "후속 수정을 커밋했습니다." }] } },
      ]);
      assert.equal(runHook("Stop", { stop_hook_active: false }).decision, "block");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});
