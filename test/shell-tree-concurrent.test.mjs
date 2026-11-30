import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordShellTreeWrite } from "../scripts/governance/shell-tree.mjs";
import {
  bytes,
  leftOut,
  named,
  passes,
  rejects,
  sessionId,
  stale,
  testCommand,
  turn,
  undetermined,
  undeterminedLine,
  unproven,
  unprovenLine,
  unreported,
  unreportedLine,
} from "./shell-tree-fixture.mjs";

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
