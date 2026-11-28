import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { factDigest } from "../scripts/graph/reducer.mjs";
import { dispatch } from "../scripts/graph/state-machine.mjs";
import { exec, ref, writer } from "./graph-integrate.test.mjs";

export { exec, ref, writer };
const names = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const ids = count => Array.from({ length: count }, (_, i) => names[i]);

// One scripted gate for every member: it logs HEAD plus the member files present in the worktree, then exits per a
// JSON table keyed by the sorted present files (default green). The baseline has no member file, so it is green.
const gateScript = [
  `const fs=require("fs"),cp=require("child_process");`,
  `const [log,tablePath,...ids]=process.argv.slice(1);`,
  `const present=ids.filter(i=>fs.existsSync(i)).sort();`,
  `const head=cp.execFileSync("git",["rev-parse","HEAD"]).toString().trim();`,
  `fs.appendFileSync(log,JSON.stringify({head,present})+"\\n");`,
  `process.exit(JSON.parse(fs.readFileSync(tablePath,"utf8"))[present.join(",")]??0);`,
].join("");

/** A v2 run with `count` write nodes sharing one scripted gate. `policy` merges into policy.integration. */
export async function batchFixture(t, { count = 4, policy = { Bmax: 4 }, table = {}, extra = () => ({}) } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "graph-batch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "repo"), root = join(dir, "store"), options = { root, workspace, run: "r" };
  const log = join(dir, "gate.log"), tablePath = join(dir, "table.json");
  const git = async (...args) => (await exec("git", args, { cwd: workspace })).stdout.trim();
  await mkdir(workspace);
  await mkdir(root);
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@invalid");
  await writeFile(join(workspace, "source"), "base\n");
  await git("add", ".");
  await git("commit", "-qm", "base");
  await writeFile(tablePath, JSON.stringify(table));
  const all = ids(count);
  const gateArgv = [process.execPath, "-e", gateScript, log, tablePath, ...all];
  const nodes = all.map(id => writer(id, { gateArgv, ...extra(id) }));
  const call = (command, args) => dispatch(command, { ...options, ...args });
  await call("compile", { spec: { schemaVersion: 2, nodes, policy: { integration: { maxOpenWorktrees: 24, ...policy } } } });
  const seal = async id => {
    const c = await call("claim", { node: id, expectedRev: 1, opId: `claim-${id}` });
    await call("start", { token: c.instructionPath, hostHandle: id });
    await writeFile(join(c.worktreePath, id), `${id}\n`);
    const provenance = { evidenceSpans: [{ spanId: "s", path: id, startLine: 1, endLine: 1 }],
      claims: [{ claimId: "c", text: id, spanIds: ["s"] }], edgeCases: [], failureEvidence: [] };
    provenance.factDigest = factDigest(provenance);
    const settled = await call("settle", { opId: `seal-${id}`, token: c.instructionPath, outcome: "success",
      receipt: { workerReportedStatus: "completed", inlineSummary: id, provenance } });
    assert.equal(settled.status, "sealed");
    return c;
  };
  const gateRuns = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { ...options, dir, options, git, call, seal, gateRuns, ids: all,
    setTable: value => writeFile(tablePath, JSON.stringify(value)),
    integrate: opId => call("integrate", { opId }), status: () => call("status") };
}
