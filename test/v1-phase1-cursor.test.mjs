import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { decideIncrementalHookAction, resolveCursorCachePath } from "../scripts/governance/cursor-cache.mjs";
import { readTranscriptSteps } from "../scripts/hook-io.mjs";
import { handlePostInvocation } from "../scripts/post-invocation.mjs";
import { decideHookAction } from "../scripts/transcript/decide-post.mjs";
import { readIncrementalJsonl } from "../scripts/v1/hlc-ledger.mjs";

function makeTemp(t) {
  const dir = mkdtempSync(join(tmpdir(), "hstack-cursor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, transcript: join(dir, "transcript.jsonl"), dataDir: join(dir, "data") };
}

test("200-turn incremental PostInvocation matches full decideHookAction identically in O(delta) bytes", (t) => {
  const { transcript, dataDir } = makeTemp(t);
  writeFileSync(transcript, "", "utf8");
  let totalBytesRead = 0;
  const steadyLatencies = [];

  for (let turn = 0; turn < 200; turn += 1) {
    const base = turn * 3;
    const isDrifted = turn % 11 === 3;
    const isEnglishReq = turn % 29 === 5;
    const rows = [
      {
        type: "USER_INPUT",
        stepIndex: base,
        content: isEnglishReq ? "Write the release notes in English please." : `작업 ${turn}을 진행해 줘`,
      },
      {
        type: "PLANNER_RESPONSE",
        stepIndex: base + 1,
        thinking: isDrifted
          ? "I should inspect the repository carefully before making any edits to the modules."
          : "이 추론과 생각 요약은 반드시 한국어로만 작성한다. 필요한 파일을 확인한다.",
        content: isEnglishReq
          ? "Here are the requested English release notes for this version."
          : isDrifted
            ? "I will now explain the entire architecture in plain English sentences."
            : `작업 ${turn}의 결과를 한국어로 정리했습니다.`,
        toolCalls: [],
      },
    ];
    appendFileSync(transcript, rows.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");

    const t0 = performance.now();
    const inc = decideIncrementalHookAction({ transcriptPath: transcript, dataDir });
    const dt = performance.now() - t0;
    if (turn >= 5) steadyLatencies.push(dt);

    assert.ok(inc, `turn ${turn} must use incremental path`);
    totalBytesRead += inc.bytesRead;
    if (turn > 0) assert.equal(inc.cacheHit, true, `turn ${turn} should hit cursor cache`);

    // Compare against full scratch replay on periodic + drifted turns to prove exact determinism.
    if (turn % 7 === 0 || isDrifted || isEnglishReq || turn === 199) {
      const fullSteps = readTranscriptSteps(transcript);
      const expected = decideHookAction(fullSteps);
      assert.deepEqual(inc.decision, expected, `turn ${turn} mismatch`);
    }

    // If hook asked to inject a drift marker, append it just as the host runtime does.
    if (inc.decision.action === "inject") {
      appendFileSync(
        transcript,
        `${JSON.stringify({ type: "SYSTEM_MESSAGE", stepIndex: base + 2, content: inc.decision.message })}\n`,
        "utf8",
      );
    }
  }

  // Structural O(delta) invariant: across 200 turns, cumulative bytes read equals exactly 1x the final file size
  // (versus ~100x under O(N^2) full-file rescanning).
  const finalSize = readIncrementalJsonl(transcript, null).cursor.offset;
  assert.ok(totalBytesRead <= finalSize, `Expected O(delta) bytesRead <= ${finalSize}, got ${totalBytesRead}`);

  const sorted = [...steadyLatencies].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  assert.ok(p50 <= 5, `Expected steady-state incremental hook median <= 5ms, got ${p50.toFixed(3)}ms`);
});

test("cursor cache detects same-inode in-place rewrite, truncation, inode swap, partial line, corrupt cache, and readTextFile bypass", (t) => {
  const { dir, transcript, dataDir } = makeTemp(t);
  const row1 = { type: "USER_INPUT", stepIndex: 0, content: "한국어로 답해 줘" };
  const row2 = {
    type: "PLANNER_RESPONSE",
    stepIndex: 1,
    thinking: "이 추론과 생각 요약은 반드시 한국어로만 작성한다.",
    content: "한국어 응답입니다.",
  };
  writeFileSync(transcript, `${JSON.stringify(row1)}\n${JSON.stringify(row2)}\n`, "utf8");

  const r1 = decideIncrementalHookAction({ transcriptPath: transcript, dataDir });
  assert.equal(r1.decision.action, "noop");
  assert.equal(r1.reset, false);

  // 1) Partial trailing line (no newline): offset does not advance prematurely.
  const partial = JSON.stringify({
    type: "PLANNER_RESPONSE",
    stepIndex: 2,
    thinking: "This reasoning accidentally drifted completely into English prose.",
    content: "This final answer also drifted into English prose.",
  });
  appendFileSync(transcript, partial.slice(0, 40), "utf8");
  const rPartial = decideIncrementalHookAction({ transcriptPath: transcript, dataDir });
  assert.equal(rPartial.bytesRead, 0);
  assert.equal(rPartial.decision.action, "noop");

  // Complete the partial line: now detected immediately.
  appendFileSync(transcript, `${partial.slice(40)}\n`, "utf8");
  const rComplete = decideIncrementalHookAction({ transcriptPath: transcript, dataDir });
  assert.equal(rComplete.decision.action, "inject");
  assert.equal(rComplete.cacheHit, true);

  // 2) Same-inode in-place rewrite with equal/larger length must trigger reset via prefixHash.
  const rewritten = [
    { type: "USER_INPUT", stepIndex: 0, content: "완전히 덮어쓴 새 대화 요청입니다. 길이를 넉넉히 늘려 같은 아이노드 덮어쓰기를 테스트합니다." },
    {
      type: "PLANNER_RESPONSE",
      stepIndex: 1,
      thinking: "이 추론과 생각 요약은 반드시 한국어로만 작성한다. 덮어쓴 새 응답을 확인한다.",
      content: "덮어쓴 새 대화가 한국어로 정상 응답되었습니다. 추가 텍스트로 크기를 크게 유지합니다.",
    },
  ]
    .map((r) => `${JSON.stringify(r)}\n`)
    .join("");
  writeFileSync(transcript, rewritten, "utf8");
  const rRewrite = decideIncrementalHookAction({ transcriptPath: transcript, dataDir });
  assert.equal(rRewrite.reset, true, "same-inode in-place rewrite must reset cursor");
  assert.equal(rRewrite.decision.action, "noop");

  // 3) Truncation resets cursor cleanly.
  truncateSync(transcript, 0);
  appendFileSync(transcript, `${JSON.stringify(row1)}\n${JSON.stringify(row2)}\n`, "utf8");
  const rTrunc = decideIncrementalHookAction({ transcriptPath: transcript, dataDir });
  assert.equal(rTrunc.reset, true);
  assert.equal(rTrunc.decision.action, "noop");

  // 4) Inode replacement (atomic rename) resets cursor cleanly.
  const replacement = join(dir, "replacement.jsonl");
  writeFileSync(replacement, `${JSON.stringify(row1)}\n${partial}\n`, "utf8");
  renameSync(replacement, transcript);
  const rSwap = decideIncrementalHookAction({ transcriptPath: transcript, dataDir });
  assert.equal(rSwap.reset, true);
  assert.equal(rSwap.decision.action, "inject");

  // 5) Corrupt cursor cache file falls back cleanly without throwing.
  const cachePath = resolveCursorCachePath(transcript, dataDir);
  writeFileSync(cachePath, "{corrupt json", "utf8");
  const rCorrupt = decideIncrementalHookAction({ transcriptPath: transcript, dataDir });
  assert.equal(rCorrupt.decision.action, "inject");

  // 6) Injected readTextFile bypasses disk cursor cache completely.
  const injectedOut = handlePostInvocation(
    JSON.stringify({ hookEventName: "PostInvocation", transcriptPath: transcript }),
    () => `${JSON.stringify(row1)}\n${JSON.stringify(row2)}\n`,
  );
  assert.deepEqual(injectedOut, {});

  // 7) Direct readIncrementalJsonl also exposes dev and prefixHash reset on same-inode rewrite, and strips UTF-8 BOM.
  const firstRead = readIncrementalJsonl(transcript, null);
  writeFileSync(transcript, `\uFEFF${rewritten}${rewritten}`, "utf8");
  const secondRead = readIncrementalJsonl(transcript, firstRead.cursor);
  assert.equal(secondRead.reset, true);
  assert.equal(secondRead.records.length, 4, "UTF-8 BOM on first JSONL line must still parse");
});
