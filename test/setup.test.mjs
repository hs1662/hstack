import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { main } from "../scripts/setup.mjs";
import { createTempDir } from "./fixtures.mjs";

const key = "showThinkingSummaries", settingId = `claude.settings.${key}`;
const read = path => JSON.parse(readFileSync(path));
function fixture(text = '{}\n', xdg = true) {
  const home = createTempDir("hstack-setup-"), checkout = join(home, "checkout"), dataDir = join(home, "data");
  const state = join(home, xdg ? "state" : ".local/state"), ledger = join(state, "hstack/install.json");
  const settings = join(home, ".claude/settings.json");
  for (const dir of [checkout, dataDir, join(home, ".claude")]) mkdirSync(dir);
  writeFileSync(settings, text);
  const env = { HOME: home, TMPDIR: home, PLUGIN_DATA: dataDir, PATH: "", ...(xdg && { XDG_STATE_HOME: state }) };
  let market = [], plugins = [];
  const calls = [], changes = [], doctors = [];
  function exec(cmd, args) {
    const op = [cmd, ...args].join(" ");
    calls.push(op);
    let stdout = "", code = 0;
    if (op === "agy --version") code = null;
    else if (args[0] === "--version") stdout = "v22.0.0";
    else if (op === "git merge-tree -h") stdout = "--write-tree";
    else if (op === "claude plugin list --json") stdout = JSON.stringify(plugins);
    else if (op === "claude plugin marketplace list --json") stdout = JSON.stringify(market);
    else {
      changes.push(op);
      if (op === `claude plugin marketplace add ${checkout} --scope user`) market = [{ name: "hstack-local", path: checkout }];
      else if (op === "claude plugin install hstack@hstack-local --scope user") plugins = [{ id: "hstack@hstack-local", scope: "user" }];
      else if (op === "claude plugin uninstall hstack@hstack-local --scope user --keep-data") plugins = [];
      else if (op === "claude plugin marketplace remove hstack-local --scope user") market = [];
      else assert.fail(`unexpected command: ${op}`);
    }
    return { code, stdout, stderr: "", timedOut: false };
  }
  const options = { env, checkout, dataDir };
  async function run(argv, expected = 0) {
    let output = "";
    const code = await main([...argv, "--json"], { ...options, exec, stdout: s => { output += s; },
      runDoctor: () => { doctors.push("doctor"); return { results: [], exitCode: 0 }; }, formatDoctor: report => JSON.stringify(report) });
    assert.equal(code, expected, output);
    return JSON.parse(output);
  }
  return { run, settings, ledger, step: () => read(ledger).steps.find(s => s.id === settingId),
    options, exec, calls, changes, doctors, dataDir };
}

test("E10 setup then uninstall leaves already-true settings byte-identical", async () => {
  const f = fixture('{\r\n  "z": 1e3, "showThinkingSummaries" : true, "a": "한글"\r\n}\r\n');
  const original = readFileSync(f.settings);
  await f.run(["setup"]);
  assert.equal(f.step().wrote, false);
  assert.deepEqual(readFileSync(f.settings), original);
  await f.run(["uninstall"]);
  assert.deepEqual(readFileSync(f.settings), original);
});

test("F17 uninstall preserves and reports the user's false setting", async () => {
  const f = fixture();
  await f.run(["setup"]);
  assert.equal(read(f.settings)[key], true);
  writeFileSync(f.settings, JSON.stringify({ [key]: false }));
  const report = await f.run(["uninstall"]);
  assert.equal(read(f.settings)[key], false);
  const step = report.steps.find(s => s.id === settingId);
  assert.equal(step.status, "preserved");
  assert.match(step.detail, /showThinkingSummaries.*false/);
});

test("F20 process death in step 4 preserves step 3 prev and resumes only remaining work", async () => {
  const f = fixture('{"showThinkingSummaries":false}');
  // Only the setup process dies. Its injected host lives in this process, like a real installation.
  const entry = new URL("../scripts/setup.mjs", import.meta.url).href;
  const script = `import { main } from ${JSON.stringify(entry)};
    const exec = async (cmd, args) => {
      if (cmd === 'claude' && args[1] === 'install') process.exit(73);
      return new Promise(resolve => { process.once('message', resolve); process.send([cmd, args]); });
    };
    const code = await main(['setup'], { ...JSON.parse(process.argv.at(-1)), exec });
    process.exit(code);`;
  const child = fork("", [JSON.stringify(f.options)], { cwd: f.options.checkout, env: f.options.env,
    execArgv: ["--input-type=module", "-e", script, "--"], timeout: 8000 });
  child.on("message", ([cmd, args]) => child.send(f.exec(cmd, args)));
  assert.deepEqual(await once(child, "exit"), [73, null]);
  const before = f.step();
  assert.deepEqual([before.had, before.prev, before.wrote], [true, false, true]);
  assert.deepEqual(read(f.ledger).steps.map(s => s.id), [settingId, "claude.marketplace"]);
  assert.equal(read(f.settings)[key], true);
  assert.deepEqual(f.changes, [`claude plugin marketplace add ${f.options.checkout} --scope user`]);
  utimesSync(f.settings, 100, 100);
  f.changes.length = 0;
  await f.run(["setup"]);
  assert.deepEqual(f.step(), before);
  assert.equal(statSync(f.settings).mtimeMs, 100000, "completed setting was rewritten");
  assert.deepEqual(f.changes, ["claude plugin install hstack@hstack-local --scope user"]);
  assert.deepEqual(f.doctors, ["doctor"]);
});

test("E10 repeated setup retains original had/prev, other keys and their order", async () => {
  const original = '{ "z": [false], "showThinkingSummaries": false, "a": 4 }\n';
  const f = fixture(original);
  await f.run(["setup"]);
  const step = f.step();
  assert.deepEqual([step.had, step.prev, step.wrote], [true, false, true]);
  assert.equal(readFileSync(f.settings, "utf8"), original.replace(': false,', ': true,'));
  f.changes.length = 0;
  await f.run(["setup"]);
  assert.deepEqual(f.step(), step);
  assert.deepEqual(f.changes, []);
  await f.run(["uninstall"]);
  assert.deepEqual(read(f.settings), JSON.parse(original));
  assert.deepEqual(Object.keys(read(f.settings)), ["z", key, "a"]);
});

for (const xdg of [false, true]) test(`E10 ledger uses ${xdg ? "XDG_STATE_HOME" : "HOME/.local/state"}; had:false removes only its key`, async () => {
  const f = fixture('{"z":1,"a":2}', xdg);
  await f.run(["setup"]);
  assert.deepEqual([f.step().had, f.step().prev, f.step().wrote], [false, null, true]);
  assert.equal(read(f.settings)[key], true);
  await f.run(["uninstall"]);
  assert.deepEqual(Object.entries(read(f.settings)), [["z", 1], ["a", 2]]);
});

for (const corrupt of ["settings", "ledger"]) test(`F17 corrupt ${corrupt} fails without mutation`, async () => {
  const f = fixture();
  await f.run(["setup"]);
  writeFileSync(f[corrupt], "{broken");
  const paths = [f.settings, f.ledger], before = paths.map(p => readFileSync(p));
  f.calls.length = 0;
  for (const cmd of ["setup", "uninstall"]) {
    assert.ok((await f.run([cmd], 1)).error);
    assert.deepEqual(paths.map(p => readFileSync(p)), before);
    assert.deepEqual(f.calls, []);
  }
});

for (const purge of [false, true]) test(`F17 dry-run is inert; uninstall purge=${purge}`, async () => {
  const f = fixture(), audit = join(f.dataDir, "audit.jsonl");
  writeFileSync(audit, "original\n");
  const original = readFileSync(f.settings);
  await f.run(["setup", "--dry-run"]);
  assert.deepEqual(readFileSync(f.settings), original);
  assert.equal(existsSync(f.ledger), false);
  assert.deepEqual([f.changes, f.doctors], [[], []]);
  await f.run(["setup"]);
  const before = [f.settings, f.ledger].map(p => readFileSync(p));
  f.changes.length = 0;
  await f.run(["uninstall", "--purge", "--dry-run"]);
  assert.deepEqual([f.settings, f.ledger].map(p => readFileSync(p)), before);
  assert.deepEqual(f.changes, []);
  assert.equal(readFileSync(audit, "utf8"), "original\n");
  await f.run(purge ? ["uninstall", "--purge"] : ["uninstall"]);
  if (purge) assert.equal(existsSync(f.dataDir), false);
  else assert.equal(readFileSync(audit, "utf8"), "original\n");
});

test("E10 setup CLI rejects unknown commands and flags with usage code 2", async () => {
  const f = fixture();
  for (const argv of [["typo"], ["setup", "--typo"], ["doctor", "--typo"], ["uninstall", "--typo"]]) {
    assert.ok((await f.run(argv, 2)).error);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(f.ledger), false);
});

test("CLAUDE_CONFIG_DIR directs setup and uninstall to the custom settings directory", async () => {
  const f = fixture('{"keep":1}\n');
  const customDir = join(f.options.env.HOME, "custom-claude");
  const customSettings = join(customDir, "settings.json");
  mkdirSync(customDir, { recursive: true });
  writeFileSync(customSettings, '{"z":1}\n');
  f.options.env.CLAUDE_CONFIG_DIR = customDir;
  await f.run(["setup"]);
  assert.equal(read(customSettings)[key], true);
  assert.deepEqual(read(f.settings), { keep: 1 });
  assert.equal(f.step().file, customSettings);
  await f.run(["uninstall"]);
  assert.deepEqual(read(customSettings), { z: 1 });
  assert.deepEqual(read(f.settings), { keep: 1 });
});

test("relative CLAUDE_CONFIG_DIR fails without mutating settings or ledger", async () => {
  const f = fixture();
  f.options.env.CLAUDE_CONFIG_DIR = "relative/claude";
  const before = readFileSync(f.settings);
  const res = await f.run(["setup"], 1);
  assert.match(res.error, /CLAUDE_CONFIG_DIR/);
  assert.deepEqual(readFileSync(f.settings), before);
  assert.equal(existsSync(f.ledger), false);
});

test("uninstall accepts a legacy ~/.claude/settings.json ledger even when CLAUDE_CONFIG_DIR is set later", async () => {
  const f = fixture('{"a":1}\n');
  await f.run(["setup"]);
  assert.equal(read(f.settings)[key], true);
  const customDir = join(f.options.env.HOME, "later-claude");
  mkdirSync(customDir, { recursive: true });
  writeFileSync(join(customDir, "settings.json"), '{"other":true}\n');
  f.options.env.CLAUDE_CONFIG_DIR = customDir;
  await f.run(["uninstall"]);
  assert.deepEqual(read(f.settings), { a: 1 });
  assert.deepEqual(read(join(customDir, "settings.json")), { other: true });
});
