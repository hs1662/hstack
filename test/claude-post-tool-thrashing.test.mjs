import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { handleClaude } from "../scripts/hooks/claude.mjs";

function setupClaudeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), "hstack-claude-thrash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "repo");
  const dataDir = join(dir, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const sessionId = "9a4b7c1e-2222-4333-8444-555566667777";
  const transcriptPath = join(dir, `${sessionId}.jsonl`);
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  for (const key of ["PLUGIN_ROOT", "PLUGIN_DATA", "HSTACK_HOST"]) delete process.env[key];
  Object.assign(process.env, {
    CLAUDE_PLUGIN_DATA: dataDir,
    CLAUDE_PLUGIN_ROOT: join(dir, "plugin"),
    HSTACK_AUTONOMY_MODE: "smart",
  });
  const append = (...rows) => appendFileSync(transcriptPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const hook = (event, extra) =>
    handleClaude(
      JSON.stringify({
        hook_event_name: event,
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd,
        ...extra,
      }),
      event,
    );
  return { cwd, dataDir, sessionId, transcriptPath, append, hook };
}

test("Claude PostToolUseFailure triggers realtime auto_handoff mid-turn (including unflushed delta) and deduplicates Stop", (t) => {
  const { sessionId, append, hook } = setupClaudeEnv(t);
  const cmd = "node --test test/demo.test.mjs";
  append({ type: "user", sessionId, message: { role: "user", content: "테스트 실패를 고쳐 줘" } });
  // Three prior failed verification runs already in transcript (default threshold is 4).
  for (const id of ["toolu_f1", "toolu_f2", "toolu_f3"]) {
    append(
      { type: "assistant", sessionId, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd } }] } },
      { type: "user", sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "FAIL" }] } },
    );
  }
  // Fourth verification failure: tool_use is recorded, tool_result has NOT been flushed yet when PostToolUseFailure fires.
  append({ type: "assistant", sessionId, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_f4", name: "Bash", input: { command: cmd } }] } });

  const midTurn = hook("PostToolUseFailure", {
    tool_name: "Bash",
    tool_input: { command: cmd },
    tool_use_id: "toolu_f4",
    error: "Exit code 1",
  });
  assert.equal(midTurn.hookSpecificOutput?.hookEventName, "PostToolUseFailure");
  assert.match(midTurn.hookSpecificOutput?.additionalContext ?? "", /\[hstack:자가치유위임\]/);
  assert.match(midTurn.hookSpecificOutput?.additionalContext ?? "", /`Agent`/);

  // Flush the 4th failure and trigger another PostToolUseFailure + Stop: neither should double-fire auto_handoff.
  append({ type: "user", sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_f4", is_error: true, content: "FAIL" }] } });
  const repeat = hook("PostToolUseFailure", {
    tool_name: "Bash",
    tool_input: { command: cmd },
    tool_use_id: "toolu_f5",
    error: "Exit code 1",
  });
  assert.deepEqual(repeat, {});

  const stopRes = hook("Stop", { stop_hook_active: false });
  assert.doesNotMatch(stopRes.systemMessage ?? "", /\[hstack:자가치유위임\]/);
});

test("Claude PostToolUse success or autonomy off does not emit thrashing advisory", (t) => {
  const { sessionId, append, hook } = setupClaudeEnv(t);
  const cmd = "node --test test/demo.test.mjs";
  append({ type: "user", sessionId, message: { role: "user", content: "테스트 실행" } });
  for (const id of ["toolu_p1", "toolu_p2", "toolu_p3", "toolu_p4"]) {
    append(
      { type: "assistant", sessionId, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd } }] } },
      { type: "user", sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "FAIL" }] } },
    );
  }
  // Successful PostToolUse stays silent and incurs no thrashing advisory.
  const okRes = hook("PostToolUse", {
    tool_name: "Bash",
    tool_input: { command: cmd },
    tool_use_id: "toolu_ok",
    tool_response: { stdout: "pass" },
  });
  assert.deepEqual(okRes, {});

  // Autonomy off stays silent even on PostToolUseFailure.
  process.env.HSTACK_AUTONOMY_MODE = "off";
  const offRes = hook("PostToolUseFailure", {
    tool_name: "Bash",
    tool_input: { command: cmd },
    tool_use_id: "toolu_off",
    error: "Exit code 1",
  });
  assert.deepEqual(offRes, {});
});
