import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { shellCallLeavesRootAlone } from "../scripts/governance/shell-tree.mjs";
import {
  bytes,
  leftOut,
  listed,
  named,
  passes,
  rejects,
  stale,
  testCommand,
  turn,
  undetermined,
  undeterminedLine,
  unproven,
  unprovenLine,
  unprovenReason,
  unreported,
  unreportedLine,
} from "./shell-tree-fixture.mjs";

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
