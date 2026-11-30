import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectExecution, resolvePluginDataDir } from "./hook-io.mjs";
import { detectHost, resolveClaudeConfigDir, resolveHostPaths } from "./host/host-adapter.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const KEY = "showThinkingSummaries", MARKET = "hstack-local", REF = `hstack@${MARKET}`;
const SETTING = `claude.settings.${KEY}`, MP = "claude.marketplace", CP = "claude.plugin", AP = "agy.plugin";
const IDS = [SETTING, MP, CP, AP];
const USAGE = "사용법: node scripts/setup.mjs <setup|doctor|uninstall> [--dry-run] [--purge] [--json] [--strict] [--live]";
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const fail = message => { throw new Error(message); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
const note = (c, id, status, detail) => c.report.steps.push({ id, status, detail });
const preserved = (c, id, detail) => note(c, id, "preserved", `사용자가 변경한 상태 보존: ${detail}`);

async function optionalStat(path) {
  try { return await fs.lstat(path); }
  catch (e) { if (e.code !== "ENOENT") throw e; return null; }
}

async function document(path) {
  const stat = await optionalStat(path);
  if (!stat) return null;
  if (!stat.isFile()) fail(`일반 파일이 아닙니다: ${path}`);
  const text = await fs.readFile(path, "utf8");
  let value;
  try { value = JSON.parse(text); } catch { fail(`손상된 JSON: ${path}`); }
  if (!object(value)) fail(`JSON 객체가 아닙니다: ${path}`);
  return { text, value, mode: stat.mode & 0o777 };
}

async function atomic(path, text, mode = 0o600) {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    try { await handle.writeFile(text); await handle.chmod(mode); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(tmp, path);
  } finally { await fs.rm(tmp, { force: true }); }
}

// The input is already valid JSON. Find root member boundaries so unrelated
// whitespace, ordering (including numeric keys), and integer precision survive.
function members(text) {
  const tokens = text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g);
  let t = tokens.next().value;
  const fields = [];
  for (t = tokens.next().value; t[0] !== "}";) {
    const name = JSON.parse(t[0]), start = t.index;
    tokens.next(); t = tokens.next().value;
    const val = t.index;
    let depth = 0, end;
    do {
      const s = t[0];
      if (s === "{" || s === "[") depth++;
      if (s === "}" || s === "]") depth--;
      end = t.index + s.length; t = tokens.next().value;
    } while (depth);
    fields.push({ name, start, val, end, comma: t[0] === "," ? t.index : null });
    if (t[0] === ",") t = tokens.next().value;
  }
  return { fields, close: t.index };
}

async function setting(file) {
  const doc = await document(file), text = doc?.text ?? "{}\n";
  const { fields, close } = members(text);
  const hits = fields.filter(f => f.name === KEY);
  if (hits.length > 1) fail(`중복된 ${KEY}: ${file}`);
  const f = hits[0], prevRaw = f ? text.slice(f.val, f.end) : null;
  return {
    had: !!f, prev: f ? doc.value[KEY] : null, prevRaw,
    async edit(raw) {
      let next;
      if (raw !== null && f) next = text.slice(0, f.val) + raw + text.slice(f.end);
      else if (raw !== null) {
        const last = fields.at(-1), at = last?.end ?? text.indexOf("{") + 1;
        const indent = /\n([\t ]*)[^\n]*$/.exec(text.slice(0, last?.start ?? close));
        const space = indent ? `${text.includes("\r\n") ? "\r\n" : "\n"}${indent[1] || "  "}` : " ";
        next = text.slice(0, at) + (last ? "," : "") + space + `"${KEY}": ${raw}` + text.slice(at);
      } else if (f) {
        const i = fields.indexOf(f), from = f.comma === null && i ? fields[i - 1].comma : f.start;
        next = text.slice(0, from) + text.slice(f.comma === null ? f.end : f.comma + 1);
      } else return;
      // Never apply offsets to a newer document, or replace a corrupt file.
      if ((await document(file))?.text !== doc?.text) fail(`편집 중 파일이 바뀌었습니다: ${file}`);
      await atomic(file, next, doc?.mode);
    },
  };
}

// Hash file contents and relative names, not timestamps or live git metadata.
// Links are not traversed. Independent of the checkout's absolute location.
export async function pluginDigest(root) {
  if (!isAbsolute(root) || !(await fs.lstat(root)).isDirectory()) fail(`잘못된 설치 경로: ${root}`);
  const hash = createHash("sha256");
  async function walk(rel) {
    const dir = join(root, rel);
    for (const name of (await fs.readdir(dir)).sort()) {
      if (name === ".git") continue;
      const key = join(rel, name), path = join(root, key), stat = await fs.lstat(path);
      if (stat.isDirectory()) { hash.update(`d\0${key}\0`); await walk(key); }
      else if (stat.isSymbolicLink()) hash.update(`l\0${key}\0${await fs.readlink(path)}\0`);
      else if (stat.isFile()) {
        const file = createHash("sha256");
        for await (const chunk of createReadStream(path)) file.update(chunk);
        hash.update(`f\0${key}\0${file.digest("hex")}\0`);
      } else fail(`일반 파일이 아닌 플러그인 항목: ${path}`);
    }
  }
  await walk("");
  return hash.digest("hex");
}

function validateLedger(j) {
  if (j.v !== 1 || !isAbsolute(j.checkout ?? "") || typeof j.firstInstalledAt !== "string" || !Array.isArray(j.steps)) fail("지원하지 않는 설치 원장입니다.");
  const ids = new Set();
  for (const s of j.steps) {
    if (ids.has(s?.id)) fail("설치 원장 단계가 중복됩니다.");
    ids.add(s?.id);
  }
  for (const s of [...j.steps, ...(j.pending ? [j.pending] : [])]) {
    if (!object(s) || !IDS.includes(s.id) || typeof s.wrote !== "boolean") fail("설치 원장 단계가 손상됐습니다.");
    if (s.id === SETTING && (typeof s.had !== "boolean" || !Object.hasOwn(s, "prev") || !isAbsolute(s.file))) fail("설정 원장이 손상됐습니다.");
    if (s.id === SETTING && s.prevRaw != null && !same(JSON.parse(s.prevRaw), s.prev)) fail("설정의 이전 값이 손상됐습니다.");
    if (s.backup != null && (s.id !== AP || !s.wrote || !/^[0-9a-f]{64}$/.test(s.prevDigest) || !/^agy-before-[0-9a-f-]{36}$/.test(s.backup))) fail("백업 원장이 손상됐습니다.");
    if ((s.id === CP && s.ref !== REF) || (s.id === MP && s.name !== MARKET) || (s.id === AP && s.name !== "hstack")) fail("설치 원장의 대상이 다릅니다.");
  }
}

function journal(c, original) {
  const j = c.j = original ?? { v: 1, checkout: c.checkout, firstInstalledAt: new Date().toISOString(), dataDir: c.dataDir, steps: [] };
  validateLedger(j);
  if (j.checkout !== c.checkout) fail(`원장의 체크아웃이 다릅니다: ${j.checkout}`);
  for (const s of [...j.steps, j.pending].filter(Boolean)) if (s.id === SETTING && s.file !== c.settings) fail("원장의 설정 파일 경로가 다릅니다.");
  let saved = JSON.stringify(original ?? null);
  c.save = async () => {
    const snap = JSON.stringify(j);
    if (!c.dry && saved !== snap) { await atomic(c.ledger, JSON.stringify(j, null, 2) + "\n"); saved = snap; }
  };
  c.step = id => j.pending?.id === id ? j.pending : j.steps.find(s => s.id === id);
  // Only completed effects enter steps. A separate write-ahead intent closes
  // the crash window between an external CLI mutation and its checkpoint.
  c.begin = async s => {
    if (j.pending && j.pending.id !== s.id) fail(`먼저 중단된 ${j.pending.id} 단계를 복구해야 합니다.`);
    j.pending = s; await c.save();
  };
  c.finish = async s => {
    const idx = j.steps.findIndex(v => v.id === s.id);
    if (idx >= 0) j.steps[idx] = s;
    else { j.steps.push(s); j.steps.sort((a,b) => IDS.indexOf(a.id) - IDS.indexOf(b.id)); }
    if (j.pending?.id === s.id) delete j.pending;
    await c.save();
  };
}

async function cmd(c, name, ...args) {
  const r = await c.exec(name, args, { env: c.env, cwd: c.checkout, timeoutMs: 30_000 });
  if (r.code !== 0 || r.timedOut) fail(`${name} ${args.join(" ")}: ${r.stderr?.trim() || `종료 코드 ${r.code}`}`);
  return r.stdout;
}
async function list(c, name, ...args) {
  const rows = JSON.parse(await cmd(c, name, "plugin", ...args, "list", "--json"));
  if (!Array.isArray(rows) || rows.some(r => !object(r))) fail(`${name} 목록 형식이 다릅니다.`);
  return rows;
}
const plugins = c => list(c, "claude");
const hstack = p => (p.id ?? p.name)?.split("@")[0] === "hstack";
const ours = p => p.id === REF && (!p.scope || p.scope === "user");
const identity = p => Object.fromEntries(["id", "scope", "enabled", "version", "installPath", "readFromFolder", "installedAt"].filter(k => Object.hasOwn(p,k)).map(k => [k,p[k]]));
async function market(c) { return (await list(c, "claude", "marketplace")).find(m => m.name === MARKET); }
function marketPath(m) {
  if (!m) return null;
  const kind = object(m.source) ? m.source.source : m.source;
  if (kind && kind !== "directory" && !isAbsolute(kind)) return null;
  const path = m.source?.path ?? m.path ?? m.installLocation ?? (typeof kind === "string" ? kind : "");
  return path && isAbsolute(path) ? resolve(path) : null;
}
async function agy(c) {
  const p = (await list(c, "agy")).find(p => p.name === "hstack");
  if (!p) return null;
  if (typeof p.path !== "string" || !isAbsolute(p.path)) fail("agy가 설치 경로를 반환하지 않았습니다.");
  return { path: resolve(p.path), enabled: p.enabled, digest: await pluginDigest(p.path) };
}

async function preflight(c) {
  const options = { env: c.env, cwd: c.checkout, timeoutMs: 8000 };
  const version = await cmd(c, "node", "--version");
  if (!(Number(/^v?(\d+)\./.exec(version.trim())?.[1]) >= 18)) fail("Node.js 18 이상이 필요합니다.");
  await cmd(c, "git", "--version");
  // Git help exits 129 on supported releases. Unlike merging HEAD, it writes no objects.
  const help = await c.exec("git", ["merge-tree", "-h"], options);
  if (![0,129].includes(help.code) || !/--write-tree\b/.test(`${help.stdout} ${help.stderr}`)) fail("git merge-tree --write-tree가 필요합니다.");
  note(c, "prerequisites", "ok", "Node.js와 git 확인");
  const hosts = {};
  for (const name of ["claude", "agy"]) {
    const r = await c.exec(name, ["--version"], options);
    if (r.timedOut || (r.code !== null && r.code !== 0 && r.code !== 127)) fail(`${name} 버전 확인 실패`);
    hosts[name] = r.code === 0;
    note(c, name, hosts[name] ? "ok" : "skipped", hosts[name] ? r.stdout.trim() : "호스트 없음");
  }
  return hosts;
}

async function setupSetting(c) {
  const view = await setting(c.settings), old = c.step(SETTING);
  const s = old ?? { id: SETTING, file: c.settings, had: view.had, prev: view.prev, prevRaw: view.prevRaw, wrote: false };
  if (view.prev !== true) {
    await c.begin({ ...s, wrote: true });
    if (!c.dry) await view.edit("true");
    await c.finish({ ...s, wrote: true });
    note(c, SETTING, "change", `${KEY} = true`);
  } else { await c.finish(s); note(c, SETTING, "unchanged", "이미 true"); }
}

async function setupClaude(c) {
  const existing = (await plugins(c)).find(hstack);
  let m = c.step(MP) ?? { id: MP, name: MARKET, added: false, wrote: false };
  if (!existing || c.j.pending?.id === MP) {
    const current = await market(c);
    if (!current) {
      m = { ...m, path: c.checkout, added: true, wrote: true };
      await c.begin(m);
      if (!c.dry) {
        await cmd(c, "claude", "plugin", "marketplace", "add", c.checkout, "--scope", "user");
        if (marketPath(await market(c)) !== c.checkout) fail("마켓플레이스 등록 경로를 확인하지 못했습니다.");
      }
      note(c, MP, "change", `${MARKET} 추가`);
    } else if (!existing && marketPath(current) !== c.checkout) fail(`${MARKET} 이름에 다른 마켓플레이스가 있습니다. 변경하지 않습니다.`);
  }
  await c.finish(m);
  let s = c.step(CP) ?? { id: CP, ref: REF, installed: false, wrote: false };
  if (!existing) {
    s = { ...s, installed: true, wrote: true };
    await c.begin(s);
    if (!c.dry) {
      await cmd(c, "claude", "plugin", "install", REF, "--scope", "user");
      const installed = (await plugins(c)).find(ours);
      if (!installed) fail("Claude 플러그인 설치를 확인하지 못했습니다.");
      s.identity = identity(installed);
    }
    note(c, CP, "change", `${REF} 설치`);
  } else {
    if (c.j.pending?.id === CP && !s.identity && ours(existing)) s = { ...s, identity: identity(existing) };
    note(c, CP, "unchanged", "이미 설치됨");
  }
  await c.finish(s);
}

async function verifiedBackup(c, s) {
  if (!s.backup) fail("이전 agy 설치본의 백업이 없습니다.");
  const path = join(dirname(c.ledger), s.backup, "hstack");
  if (await pluginDigest(path) !== s.prevDigest) fail("agy 백업 내용이 원장과 다릅니다. 변경하지 않습니다.");
  return path;
}

async function setupAgy(c) {
  const current = await agy(c), goal = await pluginDigest(c.checkout);
  const old = c.step(AP);
  let s = old ?? { id: AP, name: "hstack", installed: false, wrote: false, prevDigest: current?.digest ?? null };
  if (current?.digest === goal) {
    if (c.j.pending?.id === AP) s = { ...s, digest: goal, path: current.path, enabled: current.enabled };
    await c.finish(s); note(c, AP, "unchanged", "설치본 해시 일치"); return;
  }
  if (current && (inside(c.checkout, current.path) || inside(dirname(c.ledger), current.path))) fail("agy 설치본이 체크아웃이나 원장을 포함합니다.");
  if (!s.wrote && current) {
    // The old revision is not recoverable from its digest or version. Stage a
    // private verified copy before allowing the host to remove the original.
    s = { ...s, prevDigest: current.digest, prevEnabled: current.enabled, backup: `agy-before-${randomUUID()}` };
    if (!c.dry) {
      const base = dirname(c.ledger), backup = join(base, s.backup);
      await fs.mkdir(base, { recursive: true, mode: 0o700 });
      await fs.mkdir(backup, { mode: 0o700 });
      try {
        await fs.cp(current.path, join(backup, "hstack"), { recursive: true, verbatimSymlinks: true });
        await verifiedBackup(c, s);
      } catch (e) { await fs.rm(backup, { recursive: true, force: true }); throw e; }
    }
  } else if (s.backup && !c.dry) await verifiedBackup(c, s);
  if (!s.wrote && !current) s = { ...s, prevDigest: null };
  s = { ...s, installed: true, wrote: true, digest: goal, enabled: true };
  await c.begin(s);
  if (!c.dry) {
    if (current) await cmd(c, "agy", "plugin", "uninstall", "hstack");
    await cmd(c, "agy", "plugin", "install", c.checkout);
    const after = await agy(c);
    if (after?.digest !== goal) fail("agy 설치본 해시가 체크아웃과 다릅니다.");
    s = { ...s, enabled: after.enabled, path: after.path };
  }
  await c.finish(s); note(c, AP, "change", current ? "이전 설치본 교체" : "설치");
}

async function doctor(c) {
  if (c.dry) { note(c, "doctor", "planned", "탐침을 실행하지 않음"); return 0; }
  const r = await c.runDoctor({ env: c.env, exec: c.exec, checkout: c.checkout, dataDir: c.dataDir, strict: c.strict, live: c.live });
  const formatted = c.formatDoctor(r, { json: c.json });
  c.report.doctor = c.json ? JSON.parse(formatted) : formatted;
  return r.exitCode;
}

async function setup(c) {
  const hosts = await preflight(c);
  if (c.j.undo) fail("중단된 uninstall을 먼저 마치세요.");
  if (hosts.claude) { await setupSetting(c); await setupClaude(c); }
  if (hosts.agy) await setupAgy(c);
  if (c.j.pending) fail(`중단된 단계의 호스트가 없습니다: ${c.j.pending.id}`);
  await c.save();
  return doctor(c);
}

async function undo(c, s) {
  if (!s.wrote) return;
  if (s.id === SETTING) {
    const view = await setting(c.settings);
    if (view.prev !== true) return preserved(c, s.id, `${KEY} = ${view.had ? JSON.stringify(view.prev) : "(없음)"}`);
    if (!c.dry) await view.edit(s.had ? s.prevRaw ?? JSON.stringify(s.prev) : null);
  } else if (s.id === CP) {
    const p = (await plugins(c)).find(ours);
    if (!p || !s.identity || !same(identity(p), s.identity)) return preserved(c, s.id, "설치 등록이 달라졌습니다.");
    if (!c.dry) {
      await cmd(c, "claude", "plugin", "uninstall", REF, "--scope", "user", "--keep-data");
      if ((await plugins(c)).some(ours)) fail("Claude 플러그인 제거를 확인하지 못했습니다.");
    }
    c.removedClaude = true;
  } else if (s.id === MP) {
    if (marketPath(await market(c)) !== s.path || !s.path) return preserved(c, s.id, "마켓플레이스 경로가 다릅니다.");
    if ((await plugins(c)).some(p => p.id?.endsWith(`@${MARKET}`) && !(c.dry && c.removedClaude && ours(p)))) return preserved(c, s.id, "마켓플레이스에 사용 중인 플러그인이 있습니다.");
    if (!c.dry) {
      await cmd(c, "claude", "plugin", "marketplace", "remove", MARKET, "--scope", "user");
      // Another scope may still declare this marketplace. Do not remove it.
      if (await market(c) && Object.hasOwn((await document(c.settings))?.value.extraKnownMarketplaces ?? {}, MARKET)) fail("사용자 마켓플레이스 제거를 확인하지 못했습니다.");
    }
  } else if (s.id === AP) {
    const current = await agy(c);
    const resume = c.j.undo === AP || c.j.pending?.id === AP;
    if (!current && !resume || current && (current.digest !== s.digest || (s.enabled != null && current.enabled !== s.enabled) || (s.path && current.path !== s.path))) return preserved(c, s.id, "agy 설치 경로, 활성 상태 또는 내용이 다릅니다.");
    const backup = s.prevDigest ? await verifiedBackup(c, s) : null;
    if (!c.dry) {
      c.j.undo = AP; await c.save();
      if (current) await cmd(c, "agy", "plugin", "uninstall", "hstack");
      if (backup) {
        await cmd(c, "agy", "plugin", "install", backup);
        if (s.prevEnabled === false) await cmd(c, "agy", "plugin", "disable", "hstack");
      }
      const after = await agy(c);
      if ((after?.digest ?? null) !== s.prevDigest || (backup && s.prevEnabled != null && after?.enabled !== s.prevEnabled)) fail("이전 agy 설치 상태를 확인하지 못했습니다.");
    }
  }
  note(c, s.id, "revert", "설치 전 상태로 원복");
}

async function purge(c) {
  const path = c.dataDir;
  if (!c.j.dataDir || path !== c.j.dataDir) { note(c, "data", "preserved", "원장에 일치하는 데이터 경로 없음"); return; }
  // An env typo such as PLUGIN_DATA=/etc must never turn purge into rm -r /etc.
  const safeRoots = [c.env.HOME, c.env.XDG_DATA_HOME, c.env.TMPDIR, "/tmp", "/var/tmp"].filter(p => p && isAbsolute(p) && p !== parse(p).root);
  if (!safeRoots.some(p => path !== resolve(p) && inside(path, resolve(p)))) fail(`홈, 데이터 또는 임시 디렉터리 밖은 자동 삭제하지 않습니다: ${path}`);
  const forbidden = [parse(path).root, c.env.HOME, c.checkout, dirname(c.ledger), dirname(c.settings)];
  if (forbidden.some(p => inside(p, path)) || inside(path, c.checkout) || inside(path, dirname(c.ledger))) fail(`데이터 삭제에 안전하지 않은 경로: ${path}`);
  if (await optionalStat(path)) {
    if (await fs.realpath(path) !== path || !(await fs.lstat(path)).isDirectory()) fail(`실제 데이터 디렉터리가 아닙니다: ${path}`);
    if (!c.dry) await fs.rm(path, { recursive: true });
    note(c, "data", "purge", `플러그인 데이터 삭제: ${path}`);
  }
}

async function uninstall(c) {
  const all = new Map(c.j.steps.map(s => [s.id,s]));
  if (c.j.pending) all.set(c.j.pending.id, c.j.pending);
  for (const id of [...IDS].reverse()) {
    const s = all.get(id); if (!s) continue;
    await undo(c, s);
    const kept = c.report.steps.at(-1)?.id === id && c.report.steps.at(-1)?.status === "preserved";
    if (s.backup && kept) note(c, id, "backup", `복원하지 않은 이전 설치본 백업: ${join(dirname(c.ledger), s.backup)}`);
    c.j.steps = c.j.steps.filter(x => x.id !== id);
    if (c.j.pending?.id === id) delete c.j.pending;
    if (c.j.undo === id) delete c.j.undo;
    await c.save();
    if (s.backup && !kept && !c.dry) await fs.rm(join(dirname(c.ledger), s.backup), { recursive: true, force: true });
  }
  if (c.purge) await purge(c);
  if (!c.dry) await fs.rm(c.ledger, { force: true });
  return 0;
}

function emit(stream, text) { (typeof stream === "function" ? stream : stream.write.bind(stream))(`${text}\n`); }
function paths(env, dataDir, checkout) {
  if (!env.HOME || !isAbsolute(env.HOME)) fail("절대 경로 HOME이 필요합니다.");
  const state = env.XDG_STATE_HOME || join(env.HOME, ".local/state");
  const host = detectHost(env), hostPaths = resolveHostPaths(host, env);
  // resolvePluginDataDir consults the process environment. Never fall through
  // to the process's tmpdir or hook context when a separate env is injected.
  const explicit = env.PLUGIN_DATA || env.CLAUDE_PLUGIN_DATA || env.HSTACK_DATA_DIR;
  const data = dataDir ?? (env === process.env ? resolvePluginDataDir() : explicit ? hostPaths.dataDir : join(env.TMPDIR || join(env.HOME,".cache"), "hstack-data"));
  if (!isAbsolute(state) || !isAbsolute(data)) fail("상태 및 데이터 디렉터리는 절대 경로여야 합니다.");
  const defaultSettings = join(env.HOME, ".claude/settings.json");
  const settings = join(resolveClaudeConfigDir(env), "settings.json");
  return { checkout: resolve(checkout), settings, defaultSettings, ledger: join(state, "hstack/install.json"), dataDir: resolve(data) };
}

export async function main(argv, { env = process.env, exec, stdout = process.stdout, stderr = process.stderr, checkout = ROOT, dataDir, runDoctor, formatDoctor } = {}) {
  const [command, ...flags] = argv, json = flags.includes("--json"), dry = flags.includes("--dry-run");
  const allowed = { setup: ["--strict"], uninstall: ["--purge"], doctor: ["--live", "--strict"] };
  if (!Object.hasOwn(allowed, command) || flags.some(f => !["--json", "--dry-run", ...allowed[command]].includes(f))) {
    emit(json ? stdout : stderr, json ? JSON.stringify({ error: USAGE, exitCode: 2 }) : USAGE); return 2;
  }
  const report = { command, dryRun: dry, steps: [] };
  let code = 1;
  try {
    const c = { ...paths(env, dataDir, checkout), report, env, json, dry, live: flags.includes("--live"), strict: flags.includes("--strict"), purge: flags.includes("--purge") };
    if (!exec || (command !== "uninstall" && !dry && (!runDoctor || !formatDoctor))) {
      const probes = await import("./setup/probes.mjs");
      exec ??= probes.defaultExec; runDoctor ??= probes.runDoctor; formatDoctor ??= probes.formatDoctor;
    }
    Object.assign(c, { exec, runDoctor, formatDoctor });
    if (command === "doctor") code = await doctor(c);
    else {
      // Parse BOTH documents before the first CLI call, backup or ledger write.
      const record = await document(c.ledger);
      if (command === "uninstall" && record?.value) {
        const recorded = [...(Array.isArray(record.value.steps) ? record.value.steps : []), record.value.pending]
          .find(s => s?.id === SETTING && typeof s.file === "string");
        if (recorded && recorded.file === c.defaultSettings && recorded.file !== c.settings) {
          c.settings = recorded.file;
        }
      }
      await setting(c.settings);
      if (!record && command === "uninstall") { note(c, "ledger", "skipped", "원장 없음: 변경하지 않음"); code = 0; }
      else { journal(c, record?.value); code = command === "setup" ? await setup(c) : await uninstall(c); }
    }
  } catch (e) { report.error = e.message; }
  if (command === "doctor" && !dry && !report.error) emit(stdout, json ? JSON.stringify(report.doctor) : report.doctor);
  else if (json) emit(stdout, JSON.stringify({ ...report, exitCode: code }));
  else {
    for (const s of report.steps) emit(stdout, `${s.id}: ${s.detail}`);
    if (report.doctor != null) emit(stdout, report.doctor);
    if (report.error) emit(stderr, report.error);
  }
  return code;
}

if (isDirectExecution(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
