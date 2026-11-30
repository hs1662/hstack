// Worktree measurements around shell calls: the completion gate reads them to tell which call changed the tree,
// and which changes happened while no call of this session could have written to the repository.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { treeOid } from "../ham/receipt.mjs";
import { safeSegment } from "../ham/runs.mjs";
import { classifyCommand, hasUnquotedBackgroundOrSubshell, readHeadInGitRoot, resolveGitRootFast, splitShellSegments } from "./fact-ledger.mjs";

// Each git call gets this long; a slow repository leaves the call unmeasured instead of stalling the hook.
const MEASURE_TIMEOUT_MS = 1000;
// A measurement line is stamped once the tree has been read. A line that does not say how long the reading took is
// taken to have started it this long before: the whole git budget of one measurement.
const MEASURE_SLACK_MS = 6 * MEASURE_TIMEOUT_MS;
// A listing or a change list beyond these is not kept, and the gate reads the interval as unknown.
const ENTRIES_MAX_CHARS = 8 * 1024 * 1024;
const CHANGED_MAX_PATHS = 200;
const WRITE_MAX_PATHS = 64;
const PHASES = new Set(["before", "after", "skip", "end", "write"]);
const recordsPath = (dataDir, conversationKey) => join(dataDir, "shell-trees", `${safeSegment(conversationKey)}.jsonl`);
const entriesPath = (dataDir, conversationKey, root) =>
  join(dataDir, "shell-trees", `${safeSegment(conversationKey)}.${createHash("sha256").update(root).digest("hex").slice(0, 12)}.entries`);

// Every line kind in file order; null when the file is there but cannot be read.
function readRows(dataDir, conversationKey) {
  let text;
  try {
    text = readFileSync(recordsPath(dataDir, conversationKey), "utf8");
  } catch (err) {
    return err?.code === "ENOENT" ? [] : null;
  }
  const rows = [];
  for (const raw of text.split("\n")) {
    try {
      const row = JSON.parse(raw);
      if (row && typeof row.id === "string" && PHASES.has(row.phase)) rows.push(row);
    } catch {}
  }
  return rows;
}

// The measurement lines only. Lines written before the path fields existed read the same way.
export function readShellTreeRecords(dataDir, conversationKey) {
  return (readRows(dataDir, conversationKey) ?? []).filter((row) => row.phase === "before" || row.phase === "after");
}

// One O_APPEND write per line, so concurrent hook processes never interleave inside a record.
function append(dataDir, conversationKey, record) {
  mkdirSync(join(dataDir, "shell-trees"), { recursive: true });
  appendFileSync(recordsPath(dataDir, conversationKey), `${JSON.stringify({ v: 2, ...record, at: new Date().toISOString() })}\n`, { encoding: "utf8", flag: "a" });
}

function cachedTree(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(80);
    const text = head.toString("utf8", 0, readSync(fd, head, 0, head.length, 0));
    return text.includes("\n") ? text.slice(0, text.indexOf("\n")) : "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseEntries(text) {
  const entries = new Map();
  for (const entry of text.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab > 0) entries.set(entry.slice(tab + 1), entry.slice(0, tab));
  }
  return entries;
}

// The directory as git would name it under its root: symlinks resolved as far as the path exists.
function realDirectory(dir) {
  try {
    return realpathSync(dir);
  } catch {
    const parent = dirname(dir);
    return parent === dir ? dir : join(realDirectory(parent), basename(dir));
  }
}

// The paths whose mode or content differs from this session's previous measurement of the repository, worked out from
// the listing the measurement already read, so no git call is added. An unchanged tree costs one 80-byte read.
// Any failure leaves the fields out; the gate then knows the tree changed but not where.
function pathsSinceLastMeasurement(dataDir, conversationKey, root, tree, entries) {
  try {
    const file = entriesPath(dataDir, conversationKey, root);
    const prev = cachedTree(file);
    if (prev === tree) return {};
    if (typeof entries !== "string" || entries.length > ENTRIES_MAX_CHARS) {
      rmSync(file, { force: true });
      return {};
    }
    let fields = {};
    if (prev) {
      const before = parseEntries(readFileSync(file, "utf8").slice(prev.length + 1));
      const now = parseEntries(entries);
      const changed = [];
      for (const [path, entry] of now) if (before.get(path) !== entry) changed.push(path);
      for (const path of before.keys()) if (!now.has(path)) changed.push(path);
      fields = changed.length > CHANGED_MAX_PATHS ? { prev, more: true } : { prev, changed };
    }
    const scratch = `${file}.${process.pid}.tmp`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(scratch, `${tree}\n${entries}`);
    renameSync(scratch, file);
    return fields;
  } catch {
    return {};
  }
}

const COMMAND_HEAD_CHARS = 120;
// The start of a call's command line, on one line. The gate only shows it, to say which call a change came under
// when timing alone ties the change to the session; a subagent's command line is in no transcript the gate reads.
const commandHead = (command) => {
  const line = typeof command === "string" ? command.replace(/\s+/g, " ").trim() : "";
  return line ? { cmd: Array.from(line).slice(0, COMMAND_HEAD_CHARS).join("") } : {};
};

function measure(dataDir, conversationKey, id, phase, cwd, quiet = false, command = "") {
  const root = resolveGitRootFast(cwd);
  if (!root) return false;
  let entries = null;
  const began = Date.now();
  const tree = treeOid(root, { keepObjects: false, timeoutMs: MEASURE_TIMEOUT_MS, onEntries: (text) => { entries = text; } });
  const head = readHeadInGitRoot(root);
  const paths = pathsSinceLastMeasurement(dataDir, conversationKey, root, tree, entries);
  // ms: how long ago the reading began when the line is written, so a reader knows how far before the line's own
  // time the tree may have been read.
  append(dataDir, conversationKey, { id, phase, root, tree, head, ms: Date.now() - began, ...(quiet ? { quiet: true } : {}),
    ...commandHead(command), ...paths });
  return true;
}

// A call that could write but is not measured still leaves a line, so the gate never mistakes its time for idle time.
// open: the call runs in the foreground and PostToolUse will close it; without it the call may leave work running.
export function recordShellTreeSkip({ dataDir, conversationKey, toolUseId, cwd, quiet = false, open = false, command = "" }) {
  try {
    if (!toolUseId || !cwd) return false;
    append(dataDir, conversationKey, { id: String(toolUseId), phase: "skip", root: resolveGitRootFast(cwd),
      ...(quiet ? { quiet: true } : {}), ...(open ? { open: true } : {}), ...commandHead(command) });
    return true;
  } catch {
    return false;
  }
}

// A measurement that fails before the call leaves a skip line, which the gate reads as an unmeasured call.
export function recordShellTreeBefore({ dataDir, conversationKey, toolUseId, cwd, quiet = false, command = "" }) {
  if (!toolUseId || !cwd) return false;
  try {
    if (measure(dataDir, conversationKey, String(toolUseId), "before", cwd, quiet, command)) return true;
  } catch {}
  recordShellTreeSkip({ dataDir, conversationKey, toolUseId, cwd, quiet, open: true, command });
  return false;
}

// The paths a write tool was allowed to write: a subagent's writes reach the hooks but not the main transcript.
// Each path goes down under the repository it lies in, relative to that root; one in no repository keeps a null root.
// paths: relative to the repository of cwd when inside it, absolute otherwise, as extractToolPaths gives them.
export function recordShellTreeWrite({ dataDir, conversationKey, toolUseId, cwd, paths }) {
  try {
    if (!Array.isArray(paths) || paths.length === 0) return false;
    const here = resolveGitRootFast(cwd);
    const byRoot = new Map();
    for (const path of paths.slice(0, WRITE_MAX_PATHS)) {
      const inside = Boolean(here) && !isAbsolute(path) && path !== ".." && !path.startsWith("../");
      const absolute = inside ? "" : resolve(here || cwd, path);
      const root = inside ? here : resolveGitRootFast(dirname(absolute));
      const real = inside || !root ? absolute : join(realDirectory(dirname(absolute)), basename(absolute));
      byRoot.set(root, [...(byRoot.get(root) ?? []), inside ? path : root ? relative(root, real) : absolute]);
    }
    // more: the call named more paths than a line keeps, so the gate cannot take the line as the whole of the write.
    for (const [root, list] of byRoot) {
      append(dataDir, conversationKey, { id: String(toolUseId ?? ""), phase: "write", root: root || null, paths: list,
        ...(paths.length > WRITE_MAX_PATHS ? { more: true } : {}) });
    }
    return true;
  } catch {
    return false;
  }
}

// Only a call measured before it ran is measured after, so read-only and background calls cost one file read.
// The after line is appended even when the id already has one, so a line the command forged leaves three and voids the call.
// unmeasurable: the call returned before its command finished, so the tree now says nothing about what it will write.
export function recordShellTreeAfter({ dataDir, conversationKey, toolUseId, cwd, unmeasurable = false }) {
  const id = String(toolUseId ?? "");
  let mine;
  try {
    if (!id || !cwd) return false;
    mine = (readRows(dataDir, conversationKey) ?? []).filter((row) => row.id === id);
  } catch {
    return false;
  }
  if (!mine.some((row) => row.phase === "before")) {
    // An unmeasured foreground call has ended; one sent to the background gets no end line and counts as still running.
    try {
      if (!unmeasurable && mine.some((row) => row.phase === "skip" && row.open === true)) append(dataDir, conversationKey, { id, phase: "end" });
    } catch {}
    return false;
  }
  try {
    if (!unmeasurable && measure(dataDir, conversationKey, id, "after", cwd)) return true;
  } catch {}
  // A failed measurement still leaves a line, so an after line the command forged cannot stand alone as the pair.
  try {
    append(dataDir, conversationKey, { id, phase: "after", root: null, tree: null, head: null, ...(unmeasurable ? { left: true } : {}) });
  } catch {}
  return false;
}

// Ids of calls with exactly one before and one after record of this repository, same tree and same HEAD.
export function unchangedShellCallIds(dataDir, conversationKey, gitRoot) {
  const byId = new Map();
  for (const record of readShellTreeRecords(dataDir, conversationKey)) {
    byId.set(record.id, [...(byId.get(record.id) ?? []), record]);
  }
  const unchanged = new Set();
  const usable = (record) => record.root === gitRoot && typeof record.tree === "string" && record.tree.length > 0 && typeof record.head === "string";
  for (const [id, rows] of byId) {
    const [before, after] = rows;
    if (rows.length === 2 && before.phase === "before" && after.phase === "after" && usable(before) && usable(after) &&
      before.tree === after.tree && before.head === after.head) {
      unchanged.add(id);
    }
  }
  return unchanged;
}

const within = (path, dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
const apart = (path, root) => !within(path, root) && !within(root, path);
const LOOP_WORD = /^(?:until|while|do|then|if|elif|else)\s+/;
const WAIT_WRAPPER = /^timeout\s+\d+(?:\.\d+)?[smhd]?\s+(?:bash|sh)\s+-c\s+'([^']*)'$/;
// A word the shell expands nothing in, and an assignment value it expands at most a variable in.
const LITERAL = String.raw`"[^"$\x60\\]+"|'[^']+'|[^\s;&|<>()'"\x60$\\]+`;
const VALUE = String.raw`"[^"$\x60\\]*"|'[^']*'|[^\s;&|<>()'"\x60\\]*`;
// Optional plain assignments, then `cd <literal path>` joined to the rest by `&&`, `;` or a newline.
const LEADING_CD = new RegExp(String.raw`^\s*(?:(?:export\s+)?(?:[A-Za-z_]\w*=(?:${VALUE})\s*)+(?:;|&&)\s*)*cd\s+(${LITERAL})\s*(?:&&|;|\n)`);
const DIRECTORY_CHANGE = new RegExp(String.raw`(?:^|[^\w-])(cd|pushd|popd|chdir)(?![\w-])[ \t]*(${LITERAL})?`, "g");
const KNOWN_VARIABLES = new Set(["HOME", "USER", "RANDOM", "SECONDS", "LINENO", "HOSTNAME", "PPID", "UID", "EUID"]);
// Names that hold the directory the call started in or the project directory, in any language's spelling of the environment.
const ROOT_HOLDERS = /\b(?:PWD|OLDPWD|CLAUDE_PROJECT_DIR|INIT_CWD|GIT_WORK_TREE|GIT_DIR)\b/;
const ASSIGNMENT = /(?:^|[\s;&|(])(?:(?:export|local|readonly|declare)\s+(?:-\w+\s+)*)?([A-Za-z_]\w*)=|\bfor\s+([A-Za-z_]\w*)\s+in\b|\bread\s+(?:-\w+\s+)*([A-Za-z_]\w*)/g;
const PLAIN_ASSIGNMENT = new RegExp(String.raw`(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_]\w*)=(${VALUE})`, "g");
const VARIABLE_USE = /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g;
const QUOTED_HEREDOC = /([^\n]*)<<-?\s*(['"])(\w+)\2([^\n]*)\n([\s\S]*?)\n[ \t]*\3(?=\n|$)/g;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2(?=\n|$)/g;
const DATA_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|txt|py|html|css|ya?ml|toml)$/;
// `sed -n` whose script only prints by line number or pattern: it reads its files and can write or run nothing.
const SED_ADDRESS = String.raw`(?:\d+|/(?:[^/\\\n$\x60'"]|\\.)*/)`;
const SED_PRINT = new RegExp(String.raw`^sed\s+(?:-n|-[Er]n|-n[Er])(?:\s+-[Er])?\s+(?:-e\s+)?(['"]?)(?:(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?)?p;?)+\1` +
  String.raw`(?:\s+[^\s;&|<>()$\x60'"\\*?[{-][^\s;&|<>()$\x60'"\\*?[{]*)*\s*(?:2>\s*/dev/null|2>&1)?$`);

// A segment that only reads: what the classifier calls read-only, a printing sed, or the frame of a loop around them.
function readsOnly(segment) {
  let text = segment.trim();
  while (LOOP_WORD.test(text)) text = text.replace(LOOP_WORD, "").trim();
  return text === "" || text === "done" || text === "fi" || classifyCommand(text) === "read_only" || SED_PRINT.test(text);
}

// Read-only segments, sleeps, until and while loops around them, and one timeout-wrapped shell of the same: a wait.
function onlyReadsOrWaits(command, nested = false) {
  if (hasUnquotedBackgroundOrSubshell(command)) return false;
  return splitShellSegments(command).every((segment) => {
    let text = segment.trim();
    while (LOOP_WORD.test(text)) text = text.replace(LOOP_WORD, "").trim();
    const wrapped = nested ? null : WAIT_WRAPPER.exec(text);
    return wrapped ? onlyReadsOrWaits(wrapped[1], true) : readsOnly(text);
  });
}

// Whether the command line shows the call may have written what `names` matches: a part of the line that is more than
// plain reading names it. Reading a file names it too, so a mention alone says nothing about who changed the file.
// A heredoc body is input to the command it feeds, never a line of its own.
function namesAsWritable(command, names) {
  if (!names(command)) return false;
  let fed = false;
  const line = command.replace(HEREDOC, (whole, quote, tag, body) => {
    fed ||= names(body);
    return whole.slice(0, whole.indexOf("\n"));
  });
  return fed || splitShellSegments(line).some((segment) => names(segment) && !readsOnly(segment));
}

// The directory holding .git as the path is spelled, which a symlinked checkout spells differently from its real path.
function spelledGitRoot(cwd) {
  let dir = resolve(cwd);
  for (let i = 0; i < 20; i += 1) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  return "";
}

// The shell expands nothing in a quoted heredoc. One that is program text in another language, or the content of a
// file of one, is no shell text, so its `$` and `..` are left out of the checks below; a shell script's body stays in.
function withoutDataHeredocs(command) {
  return command.replace(QUOTED_HEREDOC, (whole, before, quote, tag, after) => {
    const words = before.split(/&&|\|\||[;|]/).at(-1).trim().split(/\s+/);
    const target = />>?\s*([^\s>]+)/.exec(`${before} ${after}`)?.[1] ?? "";
    const data = /^(?:python3?|node|bun)$/.test(words[0]) ? !target
      : /^(?:cat|tee)$/.test(words[0]) && DATA_FILE.test(words[0] === "tee" ? words.at(-1) : target);
    return data && !after.includes("|") ? `${before}<<${tag}${after}\n` : whole;
  });
}

// The line with each use of a variable it assigned a plain value replaced by that value, quotes dropped and the home
// directory spelled out, so a path the line puts together from parts is read whole.
function pathsWrittenOut(command) {
  const assigned = [];
  const expand = (text, offset) => text.replace(VARIABLE_USE, (use, braced, bare, at) =>
    assigned.findLast((entry) => entry.name === (braced ?? bare) && entry.index < offset + at)?.value ?? use);
  for (const match of command.matchAll(PLAIN_ASSIGNMENT)) {
    assigned.push({ name: match[1], index: match.index, value: expand(match[2].replace(/^(["'])([\s\S]*)\1$/, "$2"), match.index) });
  }
  const home = homedir();
  return expand(command, 0).replace(/\$\{HOME\}|\$HOME\b/g, home).replace(/(^|[\s=:'"(])~(?=\/|\s|$)/g, `$1${home}`).replace(/['"\\]/g, "");
}

// The command starts in, or first changes to, a directory outside the repository and nothing on the line leads back:
// every directory change is a literal path outside it, and the line holds no path that reaches the repository or a
// directory above it, no name that holds it, no parent step, and no variable the line did not set itself.
function leavesForElsewhere(command, root, startDir, cwd) {
  const lead = LEADING_CD.exec(command);
  const rest = lead ? command.slice(lead[0].length) : command;
  const roots = [root, spelledGitRoot(cwd)].filter(Boolean);
  const staysOut = (word, mustExist) => {
    const dir = word.replace(/^(["'])([\s\S]*)\1$/, "$2");
    if (!isAbsolute(dir)) return false;
    let real = resolve(dir);
    try {
      real = realpathSync(dir);
      if (mustExist && !statSync(real).isDirectory()) return false;
    } catch {
      if (mustExist) return false;
    }
    return roots.every((path) => apart(resolve(dir), path) && apart(real, path));
  };
  // A later change to a missing directory fails and leaves the call where it was, which is still outside.
  if (!staysOut(lead ? lead[1] : startDir, true)) return false;
  for (const change of rest.matchAll(DIRECTORY_CHANGE)) {
    if (change[1] !== "cd" || !change[2] || !staysOut(change[2], false)) return false;
  }
  if (roots.some((path) => pathsWrittenOut(command).includes(path))) return false;
  if (ROOT_HOLDERS.test(command) || /(?:^|[\s=(;&|])\$['"]/.test(command)) return false;
  const plain = withoutDataHeredocs(command);
  if (/(?:^|[^.\w])\.\.(?:[^.\w]|$)/.test(plain) || /(?:^|[\s=:(])~[\w+-]/.test(plain)) return false;
  // An absolute path up to its first pattern or expansion: one that is, or may open into, a directory holding the repository.
  for (const [, word] of pathsWrittenOut(plain).matchAll(/(?:^|[\s=:(<>,;|&])(\/[^\s;&|<>()]*)/g)) {
    const cut = word.search(/[*?[{$\x60]/);
    if (!staysOut(cut === -1 ? word : word.slice(0, word.lastIndexOf("/", cut) + 1), false)) return false;
  }
  const set = [...plain.matchAll(ASSIGNMENT)].map((match) => ({ name: match[1] ?? match[2] ?? match[3], index: match.index }));
  for (const use of plain.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
    if (!KNOWN_VARIABLES.has(use[1]) && !set.some((entry) => entry.name === use[1] && entry.index < use.index)) return false;
  }
  return true;
}

// True when the command line shows the call cannot write into the repository of cwd: it only reads and waits, or it
// leaves for another directory and never points back. This reads the line, not the programs it starts: a script run
// from elsewhere can still write here unseen.
export function shellCallLeavesRootAlone({ command, cwd, runCwd = "", powershell = false }) {
  try {
    if (powershell || typeof command !== "string" || command.trim().length === 0) return false;
    if (onlyReadsOrWaits(command)) return true;
    const root = resolveGitRootFast(cwd);
    return Boolean(root) && leavesForElsewhere(command, root, runCwd || cwd, cwd);
  } catch {
    return false;
  }
}

// What this session's own records say about who could have changed a path. A second writer on the same tree (an
// editor, a person, another agent) leaves no record, so the evidence is this session's side only: the tree changed
// between two of its measurements while none of its calls that can write here was running.
// Returns null when there are no records to read; the caller then keeps every change as this session's.
// execs: the turn's shell calls from the transcript. sinceMs: when the turn began.
// toolSpans: the turn's tool calls no hook line covers, each with startMs and endMs, or a function that reads them;
// it is called only once a change turns up that such a call could explain.
export function readShellAttribution({ dataDir, conversationKey, gitRoot, execs = [], subagentDispatched = false, sinceMs = 0, toolSpans = [] }) {
  if (!gitRoot) return null;
  const rows = readRows(dataDir, conversationKey);
  if (rows === null) return null;
  const calls = new Map();
  rows.forEach((row, index) => {
    if (row.phase === "write") return;
    const call = calls.get(row.id) ?? { before: [], after: [], skip: [], end: [], first: index };
    call[row.phase].push(index);
    calls.set(row.id, call);
  });
  const atMs = (row) => {
    const ms = Date.parse(row.at);
    return Number.isNaN(ms) ? Infinity : ms;
  };
  // The earliest the tree a measurement line carries can have been read.
  const readFromMs = (row) => {
    const ms = Date.parse(row.at);
    return Number.isNaN(ms) ? -Infinity : ms - (Number.isFinite(row.ms) && row.ms >= 0 ? row.ms + 1 : MEASURE_SLACK_MS);
  };
  // Whether a tool call without a hook line overlaps the time a change between two measurements can have been made:
  // from the earliest the first tree can have been read to the stamp of the second line. That stamp comes after the
  // head was read, which follows the tree, so a call that starts in the stamp's own millisecond began after the tree
  // was read and cannot have made the change.
  let spans = null;
  const toolRan = (fromMs, toMs) => {
    spans ??= (typeof toolSpans === "function" ? toolSpans() : toolSpans) ?? [];
    return spans.some((span) => span.startMs < toMs && span.endMs >= fromMs);
  };
  const startAt = (ms) => {
    const found = rows.findIndex((row) => atMs(row) >= ms);
    return found === -1 ? rows.length : found;
  };
  // unaccounted: the hooks did not see the whole turn, because a call of the transcript that could write left no
  // line. Nothing is then given to another writer; a change this session is not known to have made stays this
  // session's when no other writer shows, and is undetermined when one does.
  const unaccounted = execs.some((exec) => !calls.has(exec.toolUseId) &&
    !(!exec.toolName && exec.kind === "read_only" && exec.hasPrepSideEffect !== true && !hasUnquotedBackgroundOrSubshell(exec.command ?? "")));
  // A subagent's calls reach this session's hooks on a host that runs it under the same session, and then they are
  // lines here like any other call. subagentUnseen: a subagent of any type was sent out and no call but the
  // transcript's own shows, so its calls went unrecorded or elsewhere, and a change nothing ties to this session is
  // undetermined.
  const own = new Set(execs.map((exec) => exec.toolUseId));
  const turnStart = startAt(sinceMs);
  const subagentUnseen = subagentDispatched && !rows.some((row, index) => index >= turnStart && row.phase !== "write" && !own.has(row.id));
  const usable = (row) => row.root === gitRoot && typeof row.tree === "string" && row.tree.length > 0 && typeof row.head === "string";
  // The quiet mark was worked out against the repository the call started in, so it holds for that repository only.
  const quiet = (row) => row.quiet === true && row.root === gitRoot;
  // lingerFrom: the first line after which a process of this session may still be writing here (a background or
  // detached call, a call that never reported its end, a call with forged lines). windows: finished foreground calls.
  let lingerFrom = Infinity;
  const windows = [];
  for (const [id, call] of calls) {
    const first = call.first;
    const measured = call.before.length === 1 && call.skip.length === 0 && call.end.length === 0 &&
      (call.after.length === 0 || (call.after.length === 1 && call.after[0] > call.before[0]));
    const skipped = call.skip.length === 1 && call.before.length === 0 && call.after.length === 0 &&
      (call.end.length === 0 || (call.end.length === 1 && rows[call.skip[0]].open === true && call.end[0] > call.skip[0]));
    if (!measured && !skipped) {
      lingerFrom = Math.min(lingerFrom, first);
      continue;
    }
    call.sound = true;
    call.quiet = quiet(rows[first]);
    if (call.quiet) continue;
    const last = measured ? call.after[0] : call.end[0];
    // A null after line written before the format carried `left` cannot tell a failed measurement from a call left running.
    const ended = last !== undefined && (skipped || typeof rows[last].tree === "string" || (rows[last].v === 2 && rows[last].left !== true));
    if (ended) windows.push({ id, start: first, end: last });
    else lingerFrom = Math.min(lingerFrom, first);
  }
  const good = [];
  rows.forEach((row, index) => { if ((row.phase === "before" || row.phase === "after") && usable(row)) good.push(index); });
  const intervals = [];
  for (let k = 1; k < good.length; k += 1) {
    const from = good[k - 1];
    const to = good[k];
    const changed = rows[to].tree === rows[from].tree ? []
      : rows[to].prev === rows[from].tree && Array.isArray(rows[to].changed) && rows[to].more !== true ? rows[to].changed : null;
    const running = windows.filter((window) => window.start < to && window.end > from).map((window) => window.id);
    intervals.push({ from, to, changed, kind: running.length > 0 ? "active" : lingerFrom < to ? "linger" : "quiet", running,
      fromMs: readFromMs(rows[from]), toMs: atMs(rows[to]) });
  }
  const commands = new Map(execs.filter((exec) => exec.toolUseId && typeof exec.command === "string").map((exec) => [exec.toolUseId, exec.command]));

  return {
    subagentUnseen,
    // sinceMs: when the snapshot the caller diffs against was taken. toolWrote: paths the transcript's write tools wrote since then.
    scope(sinceMs, toolWrote) {
      const start = startAt(sinceMs);
      const marked = new Set();
      // A write line that could not hold every path of its call leaves this session's writes unknown.
      let unseen = unaccounted || subagentUnseen;
      rows.forEach((row, index) => {
        if (index < start || row.phase !== "write") return;
        unseen ||= row.more === true;
        if (row.root === gitRoot && Array.isArray(row.paths)) for (const path of row.paths) marked.add(path);
      });
      const wrote = (path) => toolWrote(path) || marked.has(path);
      const inScope = intervals.filter((interval) => interval.to >= start);
      const seen = new Map();
      let blind = false;
      let othersSeen = false;
      // An idle interval in which a tool without a hook line ran: that call may have made the changes seen in it.
      let toolBlind = false;
      for (const interval of inScope) {
        if (interval.changed === null) {
          blind ||= interval.kind !== "quiet";
          toolBlind ||= interval.kind === "quiet" && toolRan(interval.fromMs, interval.toMs);
          continue;
        }
        if (interval.changed.length === 0) continue;
        const idleTool = interval.kind === "quiet" && toolRan(interval.fromMs, interval.toMs);
        for (const path of interval.changed) {
          const hit = seen.get(path) ?? { running: [] };
          hit[interval.kind] = true;
          hit.tool ||= idleTool;
          hit.running.push(...interval.running);
          hit.last = interval.to;
          seen.set(path, hit);
          if (interval.kind === "quiet" && !idleTool && !wrote(path)) othersSeen = true;
        }
      }
      // The stretches no interval covers: before the first measurement when nothing earlier brackets it, and after the last.
      const firstGood = good.find((index) => index >= start);
      const headEnd = firstGood === undefined ? rows.length : firstGood === good[0] ? firstGood : start;
      const tailStart = firstGood === undefined ? start - 1 : good.at(-1);
      const uncoveredCall = windows.some((window) => (headEnd > start && window.start < headEnd && window.end >= start) || window.end > tailStart);
      const accountsForRest = good.length > 0 && lingerFrom === Infinity && !blind && !uncoveredCall;
      // A tool without a hook line ran during one of those stretches, or in an idle interval whose paths are unknown.
      let loose = null;
      const toolLoose = () => (loose ??= toolBlind || (good.length > 0 && (toolRan(readFromMs(rows[good.at(-1)]), Infinity) ||
        (firstGood !== undefined && firstGood === good[0] && toolRan(sinceMs, atMs(rows[firstGood]))))));
      // A call that only reads names its files too, so only a part of a line that may write counts.
      const named = (path, hit) => hit.running.some((id) => {
        const command = commands.get(id);
        return Boolean(command) && namesAsWritable(command, (text) => text.includes(path) || text.includes(join(gitRoot, path)));
      });
      // The calls a path changed under, for the paths only that timing makes this session's.
      const underOwnCall = new Map();
      // "session": this session's write. "free": no observed active change, and the records can rule out this
      // session's writes. "unsure": this session cannot be ruled out or shown to have made the change.
      const classify = (path, contentChanged = true) => {
        if (wrote(path)) return "session";
        const hit = seen.get(path);
        if (hit?.active && named(path, hit)) return "session";
        // A quiet change does not explain a separate change while this session could also write (a call of its own
        // running, or one it left running here), and a tool without a hook line that ran in the same idle time may have made it.
        if (hit?.quiet && !hit.active && !hit.linger && !unseen) return hit.tool ? "unsure" : "free";
        // A subagent whose calls left no line may have made any change that nothing above ties to this session.
        if (subagentUnseen) return "unsure";
        // No measurement saw it change. A snapshot difference that is not a content change stays where it was.
        if (!hit && !contentChanged) return "session";
        if (hit?.active) {
          // It also changed in idle time, or another writer shows elsewhere: timing no longer points at this session alone.
          if (othersSeen || hit.quiet) return "unsure";
          // No other writer shows, so the change stays this session's, on no more than having come while its call ran.
          underOwnCall.set(path, hit.running);
          return "session";
        }
        if (hit) return "unsure";
        if (accountsForRest && !unseen) return toolLoose() ? "unsure" : "free";
        return lingerFrom !== Infinity || othersSeen ? "unsure" : "session";
      };
      // What a call of this repository did, as far as the records can say. "clear": it made none of this session's
      // changes, because the command line keeps it out of the repository or the records give every change measured
      // around it to someone else. "held": every such change is another writer's or cannot be told. "writer": the rest.
      const standings = new Map();
      const standing = (id) => {
        if (!standings.has(id)) standings.set(id, judge(id));
        return standings.get(id);
      };
      const judge = (id) => {
        const call = calls.get(id);
        if (!call?.sound) return "writer";
        const [before] = call.before;
        const [after] = call.after;
        const measured = call.before.length === 1 && call.after.length === 1 && usable(rows[before]) && usable(rows[after]);
        // A call that moved HEAD stays a writer: a commit leaves the tree as it was.
        if (measured && rows[before].head !== rows[after].head) return "writer";
        if (call.quiet) return "clear";
        if (!measured) return "writer";
        let held = false;
        for (const interval of inScope) {
          if (!(before < interval.to && after > interval.from)) continue;
          if (interval.changed === null) return "writer";
          for (const path of interval.changed) {
            const verdict = classify(path);
            if (verdict === "session") return "writer";
            held ||= verdict === "unsure";
          }
        }
        return held ? "held" : "clear";
      };
      // For a path that only timing makes this session's: the command line of the last call that was running when it
      // changed, from the main transcript or else from the start the call's own line kept. "" when neither has it,
      // null for any other path.
      const windowCommand = (path) => {
        const ids = underOwnCall.get(path);
        if (!ids) return null;
        const lineOf = (id) => commands.get(id) ?? rows[calls.get(id)?.first]?.cmd;
        return ids.map(lineOf).findLast((line) => typeof line === "string" && line.length > 0) ?? "";
      };
      // The transcript step a change left to another writer dates from if the report claims it. A call that left its
      // first line only once a measurement had seen the path change ran after the change; every call before the
      // first such one in the transcript may have run before it, so the last of those is the date. A change no
      // measurement saw is dated at the last call of all. -1 when there is no call to date it by.
      const seenStep = (path) => {
        const upTo = seen.get(path)?.last ?? Infinity;
        const steps = execs.filter((exec) => Number.isInteger(exec.stepIndex));
        const after = Math.min(Infinity, ...steps.filter((exec) => calls.get(exec.toolUseId)?.first >= upTo).map((exec) => exec.stepIndex));
        return Math.max(-1, ...steps.filter((exec) => exec.stepIndex < after).map((exec) => exec.stepIndex));
      };
      return { classify, cleared: (id) => standing(id) === "clear", held: (id) => standing(id) === "held", windowCommand, seenStep };
    },
  };
}
