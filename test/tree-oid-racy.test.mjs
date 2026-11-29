import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { treeOid } from "../scripts/ham/receipt.mjs";

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Git's racy check works on whole seconds, so each step is placed in a known second of the real clock.
const untilNextSecond = (padMs) => sleep(1000 - (Date.now() % 1000) + padMs);

test("treeOid sees a file staged and then overwritten with the same size inside one second", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hstack-tree-racy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "t@e.com");
  git("config", "user.name", "t");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/api.mjs"), "export const x = 1;\n");
  git("add", ".");
  git("commit", "-qm", "init");
  const measure = () => ({ kept: treeOid(root), scratch: treeOid(root, { keepObjects: false }) });

  // The edit lands in a later second than the commit, so the before measurement is not itself racy.
  untilNextSecond(20);
  writeFileSync(join(root, "src/api.mjs"), "export const x = 2;\n");
  const before = measure();
  untilNextSecond(20);
  execSync("touch src/api.mjs && git add src/api.mjs && printf 'export const x = 3;\\n' > src/api.mjs", { cwd: root });
  // A PostToolUse hook measures in a later second than the command ran in.
  untilNextSecond(50);
  const after = measure();

  assert.equal(readFileSync(join(root, "src/api.mjs"), "utf8"), "export const x = 3;\n");
  assert.equal(before.kept, before.scratch);
  assert.notEqual(after.kept, before.kept, "keepObjects true hid the overwrite");
  assert.notEqual(after.scratch, before.scratch, "keepObjects false hid the overwrite");
  assert.equal(after.scratch, after.kept);
  assert.equal(git("ls-tree", "-r", "--object-only", after.kept, "src/api.mjs"), git("hash-object", "src/api.mjs"));
});

function repository(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hstack-tree-oid-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q");
  git("config", "user.email", "t@e.com");
  git("config", "user.name", "t");
  writeFileSync(join(root, "api.mjs"), "export const x = 1;\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return { root, git };
}

test("treeOid sees a change to a file the index marks assume-unchanged or skip-worktree", (t) => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const { root, git } = repository(t);
    git("update-index", flag, "api.mjs");
    const before = treeOid(root, { keepObjects: false });
    writeFileSync(join(root, "api.mjs"), "export const x = 2;\n");
    const after = treeOid(root);
    assert.notEqual(after, before, flag);
    assert.equal(git("ls-tree", "-r", "--object-only", after, "api.mjs"), git("hash-object", "api.mjs"), flag);
    assert.notEqual(git("ls-files", "-v").slice(0, 1), "H", "the real index keeps its flag");
  }
});

test("treeOid refuses a work tree that holds a submodule or a nested repository", (t) => {
  const nest = (root) => {
    const sub = repository(t);
    execSync(`cp -r ${sub.root} ${join(root, "sub")}`);
  };
  const submodule = (root) => {
    const sub = repository(t);
    execFileSync("git", ["-C", root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, "sub"], { stdio: "ignore" });
  };
  for (const [label, add] of [["nested repository", nest], ["submodule", submodule]]) {
    const { root } = repository(t);
    assert.match(treeOid(root), /^[0-9a-f]{40,64}$/, "control: measurable before the repository is added");
    add(root);
    const indexAfterAdd = readFileSync(join(root, ".git/index"));
    assert.throws(() => treeOid(root), /nested repository/, label);
    assert.throws(() => treeOid(root, { keepObjects: false }), /nested repository/, label);
    assert.deepEqual(readFileSync(join(root, ".git/index")), indexAfterAdd, "the real index is untouched");
  }
});

// A file HEAD tracks stays in the gate's git status even when an ignore rule matches it, so the tree must hold it too.
test("treeOid sees a change to or the deletion of a tracked file that an ignore rule matches", (t) => {
  const rules = [
    [".gitignore", (root) => writeFileSync(join(root, ".gitignore"), "dist/\n*.log\n")],
    [".git/info/exclude", (root) => writeFileSync(join(root, ".git/info/exclude"), "dist/\n*.log\n")],
  ];
  for (const [label, ignore] of rules) {
    const { root, git } = repository(t);
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist/b.js"), "export const b = 1;\n");
    writeFileSync(join(root, "dist/*.js"), "glob name\n");
    writeFileSync(join(root, "run.log"), "one\n");
    git("add", ".");
    git("commit", "-qm", "tracked");
    ignore(root);
    const realIndex = readFileSync(join(root, ".git/index"));
    for (const keepObjects of [true, false]) {
      const base = treeOid(root, { keepObjects });
      writeFileSync(join(root, "dist/b.js"), "export const b = 2;\n");
      const changed = treeOid(root, { keepObjects });
      assert.notEqual(changed, base, `${label}: change, keepObjects ${keepObjects}`);
      writeFileSync(join(root, "dist/b.js"), "export const b = 1;\n");
      assert.equal(treeOid(root, { keepObjects }), base, `${label}: restored`);
      writeFileSync(join(root, "dist/untracked.js"), "x\n");
      writeFileSync(join(root, "other.log"), "x\n");
      assert.equal(treeOid(root, { keepObjects }), base, `${label}: untracked ignored files stay out`);
      rmSync(join(root, "dist/untracked.js"));
      rmSync(join(root, "other.log"));
      rmSync(join(root, "run.log"));
      assert.notEqual(treeOid(root, { keepObjects }), base, `${label}: deletion, keepObjects ${keepObjects}`);
      writeFileSync(join(root, "run.log"), "one\n");
    }
    writeFileSync(join(root, "dist/b.js"), "export const b = 2;\n");
    const kept = treeOid(root);
    assert.equal(git("ls-tree", "-r", "--object-only", kept, "dist/b.js"), git("hash-object", "dist/b.js"), label);
    assert.equal(git("ls-tree", "-r", "--name-only", kept, "dist/").split("\n").length, 2, "a tracked name with a glob character is one literal path");
    assert.deepEqual(readFileSync(join(root, ".git/index")), realIndex, "the real index is untouched");
  }
});
