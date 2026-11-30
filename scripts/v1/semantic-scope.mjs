// hstack v1.0 DR-02 Core: Zero-dependency Semantic Scope Algebra, ABI equivalence cache,
// Control-Flow Dominator Circuit Breaker, and HMAC-signed diffDigest release tokens.
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import { withSessionLock } from "../governance/handoff-store.mjs";

const CRITICAL_EFFECTS = new Set(["schema", "lock"]);
const ALLOWED_TOKEN_ISSUERS = new Set(["hstack-challenger", "user_vote", "human_sign_off"]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const MULTI_CHAR_OPS = [
  ">>>=",
  "===",
  "!==",
  ">>>",
  "<<=",
  ">>=",
  "**=",
  "&&=",
  "||=",
  "??=",
  "...",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "??",
  "=>",
  "++",
  "--",
  "**",
  "<<",
  ">>",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "?.",
];

const MULTI_CHAR_OPS_BY_FIRST = (() => {
  const map = new Map();
  for (const op of MULTI_CHAR_OPS) {
    const first = op[0];
    if (!map.has(first)) map.set(first, []);
    map.get(first).push(op);
  }
  return map;
})();

const JS_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "of",
  "return",
  "static",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "yield",
]);

const AUTH_VERIFY_IDENT = /^(?:verifyToken|verifySessionToken|authorize|checkPermission|requireAuth|verifyCsrf|validateCsrf)$/i;
const EXPIRY_IDENT = /^(?:expiresAt|expires_at|isExpired|exp)$/;
const TOKEN_VAR_IDENT = /^(?:token|signature|sig|secret|authHeader|csrf)$/i;
const LOCK_IDENT = /^(?:flock|acquireLock|withLock|withFileLock|withSessionLock|Mutex|renameSync)$/;
const SINK_CALL_IDENT = /^(?:writeFileSync|writeFile|renameSync|unlinkSync|rmSync|commit|grant|allow|next|respond|send|issueToken|createSession)$/;
const EFFECT_FS_IDENT = /^(?:writeFileSync|writeFile|appendFileSync|rmSync|renameSync|openSync|unlinkSync|unlink|mkdirSync)$/;
const EFFECT_NET_IDENT = /^(?:fetch|WebSocket|request|createServer)$/;
const EFFECT_SCHEMA_IDENT = /^(?:SCHEMA_VERSION|schemaVersion|migrateSchema|runMigration)$/;
const SENSITIVE_PATH_RE = /(?:^|\/)(?:auth|security|crypto|session|permission|rbac|acl|gate|guard|token|secret|lock|wal|receipt|governance)(?:\/|\.|$)/i;

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function isIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === "punct") {
    return (
      prevToken.value === "(" ||
      prevToken.value === "[" ||
      prevToken.value === "{" ||
      prevToken.value === "," ||
      prevToken.value === ";" ||
      prevToken.value === ":" ||
      prevToken.value === "?" ||
      prevToken.value === "!" ||
      prevToken.value === "=" ||
      prevToken.value === "=>"
    );
  }
  if (prevToken.type === "op") {
    return prevToken.value !== "++" && prevToken.value !== "--";
  }
  if (prevToken.type === "keyword") {
    return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
  }
  return false;
}

// Single-pass O(N) JS/TS/ESM lexer preserving exact byte offsets and 1-based line numbers.
// Comments are excluded from the returned token list so comment-disguised tokens never affect analysis.
export function tokenizeJs(source) {
  if (typeof source !== "string" || source.length === 0) return [];
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  // Track brace nesting depth for template literal `${...}` expressions.
  const templateBraceStack = [];

  function pushToken(type, value, start, end, startLine) {
    tokens.push({ type, value, start, end, line: startLine });
  }

  function advanceNewlines(from, to) {
    for (let k = from; k < to; k += 1) {
      if (source.charCodeAt(k) === 10) line += 1;
    }
  }

  function scanTemplateContinuation(startPos, startLine) {
    let k = startPos;
    while (k < len) {
      const c = source[k];
      if (c === "\\") {
        if (k + 1 < len && source[k + 1] === "\n") line += 1;
        k += 2;
        continue;
      }
      if (c === "`") {
        k += 1;
        pushToken("string", source.slice(startPos, k), startPos, k, startLine);
        i = k;
        return;
      }
      if (c === "$" && source[k + 1] === "{") {
        k += 2;
        pushToken("string", source.slice(startPos, k), startPos, k, startLine);
        templateBraceStack.push(0);
        i = k;
        return;
      }
      if (c === "\n") line += 1;
      k += 1;
    }
    pushToken("string", source.slice(startPos, len), startPos, len, startLine);
    i = len;
  }

  // Optional shebang on line 1
  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    if (nl === -1) return tokens;
    i = nl + 1;
    line = 2;
  }

  while (i < len) {
    const ch = source[i];
    const code = source.charCodeAt(i);

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    const next = source[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl + 1;
      line += 1;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      advanceNewlines(i + 2, end);
      i = end;
      continue;
    }

    // Template literal end or nested brace tracking
    if (ch === "}" && templateBraceStack.length > 0) {
      const top = templateBraceStack[templateBraceStack.length - 1];
      if (top === 0) {
        templateBraceStack.pop();
        const startLine = line;
        scanTemplateContinuation(i + 1, startLine);
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] = top - 1;
      pushToken("punct", "}", i, i + 1, line);
      i += 1;
      continue;
    }

    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
      pushToken("punct", "{", i, i + 1, line);
      i += 1;
      continue;
    }

    // String literal (' or ")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === "\\") {
          if (i + 1 < len && source[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c === "\n") {
          line += 1;
          i += 1;
          break;
        }
        i += 1;
      }
      pushToken("string", source.slice(start, i), start, i, startLine);
      continue;
    }

    // Template literal (`)
    if (ch === "`") {
      const start = i;
      const startLine = line;
      i += 1;
      scanTemplateContinuation(start, startLine);
      continue;
    }

    // Regex literal vs division operator
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      const start = i;
      const startLine = line;
      let k = i + 1;
      let inClass = false;
      let closed = false;
      while (k < len) {
        const c = source[k];
        if (c === "\\") {
          k += 2;
          continue;
        }
        if (c === "\n") break;
        if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          k += 1;
          while (k < len && /[a-zA-Z]/.test(source[k])) k += 1;
          closed = true;
          break;
        }
        k += 1;
      }
      if (closed) {
        pushToken("regex", source.slice(start, k), start, k, startLine);
        i = k;
        continue;
      }
    }

    // Number literal
    if ((code >= 48 && code <= 57) || (ch === "." && next >= "0" && next <= "9")) {
      const start = i;
      const startLine = line;
      if (ch === "0" && (next === "x" || next === "X" || next === "b" || next === "B" || next === "o" || next === "O")) {
        i += 2;
        while (i < len && /[0-9a-fA-F_n]/.test(source[i])) i += 1;
      } else {
        while (i < len && /[0-9_]/.test(source[i])) i += 1;
        if (source[i] === "." && source[i + 1] !== ".") {
          i += 1;
          while (i < len && /[0-9_]/.test(source[i])) i += 1;
        }
        if (source[i] === "e" || source[i] === "E") {
          i += 1;
          if (source[i] === "+" || source[i] === "-") i += 1;
          while (i < len && /[0-9_]/.test(source[i])) i += 1;
        }
        if (source[i] === "n") i += 1;
      }
      pushToken("number", source.slice(start, i), start, i, startLine);
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(code)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
      const val = source.slice(start, i);
      pushToken(JS_KEYWORDS.has(val) ? "keyword" : "ident", val, start, i, startLine);
      continue;
    }

    // Multi-char operators (indexed by first char for O(1) fast rejection)
    const opBucket = MULTI_CHAR_OPS_BY_FIRST.get(ch);
    let matchedOp = null;
    if (opBucket) {
      for (let b = 0; b < opBucket.length; b += 1) {
        const op = opBucket[b];
        if (source.startsWith(op, i)) {
          matchedOp = op;
          break;
        }
      }
    }
    if (matchedOp) {
      const type = matchedOp === "=>" || matchedOp === "..." ? "punct" : "op";
      pushToken(type, matchedOp, i, i + matchedOp.length, line);
      i += matchedOp.length;
      continue;
    }

    // Single-char punctuators / operators
    if ("{}()[];,:.?".includes(ch)) {
      pushToken("punct", ch, i, i + 1, line);
    } else {
      pushToken("op", ch, i, i + 1, line);
    }
    i += 1;
  }

  return tokens;
}

function unquoteString(raw) {
  if (typeof raw !== "string" || raw.length < 2) return "";
  return raw.slice(1, -1);
}

function normalizeRelPath(filePath) {
  return String(filePath || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function resolveImportTarget(fromPath, specifier) {
  if (!specifier || !specifier.startsWith(".")) return specifier;
  const baseDir = posix.dirname(normalizeRelPath(fromPath));
  const joined = baseDir === "." ? specifier : posix.join(baseDir, specifier);
  return posix.normalize(joined).replace(/^\.\//, "");
}

function findMatchingClose(tokens, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === openChar) depth += 1;
    else if (v === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseParamSignature(tokens, openParenIdx, closeParenIdx) {
  if (openParenIdx < 0 || closeParenIdx <= openParenIdx) return "()";
  const params = [];
  let depth = 0;
  let current = [];
  for (let i = openParenIdx + 1; i < closeParenIdx; i += 1) {
    const t = tokens[i];
    if (t.value === "(" || t.value === "[" || t.value === "{") depth += 1;
    else if (t.value === ")" || t.value === "]" || t.value === "}") depth -= 1;
    if (depth === 0 && t.value === ",") {
      params.push(current);
      current = [];
    } else {
      current.push(t);
    }
  }
  if (current.length > 0) params.push(current);

  const normalized = params.map((group) => {
    let rest = false;
    let hasDefault = false;
    let name = "";
    let depthInner = 0;
    for (const t of group) {
      if (t.value === "(" || t.value === "[" || t.value === "{") depthInner += 1;
      else if (t.value === ")" || t.value === "]" || t.value === "}") depthInner -= 1;
      if (depthInner === 0 && t.value === "...") rest = true;
      else if (depthInner === 0 && t.value === "=") hasDefault = true;
      else if (!name && (t.type === "ident" || t.value === "{" || t.value === "[")) {
        name = t.value === "{" ? "{...}" : t.value === "[" ? "[...]" : t.value;
      }
    }
    return `${rest ? "..." : ""}${name || "arg"}${hasDefault ? "=?" : ""}`;
  });
  return `(${normalized.join(",")})`;
}

function extractPythonScope(relPath, source) {
  try {
    const pyScript = [
      "import ast, json, sys",
      "src = sys.stdin.read()",
      "tree = ast.parse(src)",
      "exports, imports = [], []",
      "for node in tree.body:",
      "  if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):",
      "    if not node.name.startswith('_'):",
      "      args = [a.arg for a in node.args.args]",
      "      exports.append({'name': node.name, 'kind': 'async_function' if isinstance(node, ast.AsyncFunctionDef) else 'function', 'signature': f'({\",\".join(args)})'})",
      "  elif isinstance(node, ast.ClassDef) and not node.name.startswith('_'):",
      "    exports.append({'name': node.name, 'kind': 'class', 'signature': 'class'})",
      "  elif isinstance(node, ast.Import):",
      "    for alias in node.names:",
      "      imports.append({'source': alias.name, 'names': [], 'namespace': True})",
      "  elif isinstance(node, ast.ImportFrom):",
      "    imports.append({'source': ('.' * node.level) + (node.module or ''), 'names': [a.name for a in node.names if a.name != '*'], 'namespace': any(a.name == '*' for a in node.names)})",
      "print(json.dumps({'exports': exports, 'imports': imports}))",
    ].join("\n");
    const raw = execFileSync("python3", ["-c", pyScript], {
      input: source,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const parsed = JSON.parse(raw);
    const exportsList = (parsed.exports || [])
      .map((e) => ({ ...e, abiHash: sha256(`${e.kind}:${e.name}:${e.signature}`) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const abiDigest = sha256(canonicalJson(exportsList.map((e) => [e.name, e.kind, e.signature])));
    return {
      path: relPath,
      language: "python",
      exports: exportsList,
      imports: parsed.imports || [],
      effects: [],
      abiDigest,
      functions: [],
      guards: [],
    };
  } catch {
    return {
      path: relPath,
      language: "python",
      exports: [],
      imports: [],
      effects: [],
      abiDigest: sha256("[]"),
      functions: [],
      guards: [],
    };
  }
}

function collectEffectsFromTokens(tokens, imports) {
  const effects = new Set();
  for (const imp of imports) {
    const src = imp.source || "";
    if (src === "node:fs" || src === "fs" || src === "node:fs/promises" || src === "fs/promises") effects.add("fs");
    if (src === "node:http" || src === "node:https" || src === "node:net" || src === "http" || src === "https") effects.add("net");
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const next = tokens[i + 1];
    const next2 = tokens[i + 2];
    if (t.type === "ident") {
      if (EFFECT_FS_IDENT.test(t.value)) effects.add("fs");
      if (EFFECT_NET_IDENT.test(t.value)) effects.add("net");
      if (EFFECT_SCHEMA_IDENT.test(t.value)) effects.add("schema");
      if (LOCK_IDENT.test(t.value)) effects.add("lock");
      if (t.value === "timingSafeEqual" || AUTH_VERIFY_IDENT.test(t.value) || EXPIRY_IDENT.test(t.value)) {
        effects.add("auth");
      }
      if (t.value === "process" && next?.value === "." && next2?.value === "env") {
        effects.add("env");
      }
      if (t.value === "openSync" && next?.value === "(") {
        const closeIdx = findMatchingClose(tokens, i + 1, "(", ")");
        if (closeIdx > i + 1) {
          for (let k = i + 2; k < closeIdx; k += 1) {
            if (tokens[k].type === "string" && unquoteString(tokens[k].value).includes("wx")) {
              effects.add("lock");
            }
          }
        }
      }
    } else if (t.type === "string") {
      const s = unquoteString(t.value);
      if (/\b(?:CREATE|ALTER|DROP)\s+TABLE\b/i.test(s)) effects.add("schema");
    }
  }
  return Array.from(effects).sort();
}

function parseImportStatement(tokens, startIdx, relPath) {
  let i = startIdx + 1;
  if (i >= tokens.length) return { nextIdx: i, record: null };
  // Side-effect import: import './x.mjs'
  if (tokens[i].type === "string") {
    return {
      nextIdx: i + 1,
      record: { source: resolveImportTarget(relPath, unquoteString(tokens[i].value)), names: [], namespace: false },
    };
  }
  const names = [];
  let namespace = false;
  while (i < tokens.length && tokens[i].value !== "from" && tokens[i].value !== ";") {
    const t = tokens[i];
    if (t.value === "*") {
      namespace = true;
    } else if (t.value === "{") {
      const close = findMatchingClose(tokens, i, "{", "}");
      if (close === -1) break;
      let k = i + 1;
      while (k < close) {
        if (tokens[k].type === "ident" || tokens[k].type === "keyword") {
          const origName = tokens[k].value;
          names.push(origName);
          if (tokens[k + 1]?.value === "as") {
            k += 3;
            continue;
          }
        }
        k += 1;
      }
      i = close + 1;
      continue;
    } else if (t.type === "ident" && tokens[i - 1]?.value !== "as") {
      names.push("default");
    }
    i += 1;
  }
  if (tokens[i]?.value === "from" && tokens[i + 1]?.type === "string") {
    const spec = resolveImportTarget(relPath, unquoteString(tokens[i + 1].value));
    return {
      nextIdx: i + 2,
      record: { source: spec, names: Array.from(new Set(names)).sort(), namespace },
    };
  }
  return { nextIdx: i + 1, record: null };
}

function parseExportStatement(tokens, startIdx, relPath) {
  const exportsFound = [];
  const reExports = [];
  let i = startIdx + 1;
  if (i >= tokens.length) return { nextIdx: i, exportsFound, reExports };

  if (tokens[i].value === "default") {
    const next = tokens[i + 1];
    let kind = "default";
    let signature = "default";
    if (next?.value === "async" && tokens[i + 2]?.value === "function") {
      kind = "async_function";
      const open = tokens[i + 3]?.value === "(" ? i + 3 : i + 4;
      const close = tokens[open]?.value === "(" ? findMatchingClose(tokens, open, "(", ")") : -1;
      signature = parseParamSignature(tokens, open, close);
    } else if (next?.value === "function") {
      kind = "function";
      const open = tokens[i + 2]?.value === "(" ? i + 2 : i + 3;
      const close = tokens[open]?.value === "(" ? findMatchingClose(tokens, open, "(", ")") : -1;
      signature = parseParamSignature(tokens, open, close);
    } else if (next?.value === "class") {
      kind = "class";
      signature = "class";
    }
    exportsFound.push({ name: "default", kind, signature });
    return { nextIdx: i + 1, exportsFound, reExports };
  }

  if (tokens[i].value === "async" && tokens[i + 1]?.value === "function") {
    const nameTok = tokens[i + 2];
    if (nameTok?.type === "ident") {
      const open = i + 3;
      const close = tokens[open]?.value === "(" ? findMatchingClose(tokens, open, "(", ")") : -1;
      exportsFound.push({
        name: nameTok.value,
        kind: "async_function",
        signature: parseParamSignature(tokens, open, close),
      });
      return { nextIdx: close > 0 ? close + 1 : i + 3, exportsFound, reExports };
    }
  }

  if (tokens[i].value === "function") {
    const nameTok = tokens[i + 1];
    if (nameTok?.type === "ident") {
      const open = i + 2;
      const close = tokens[open]?.value === "(" ? findMatchingClose(tokens, open, "(", ")") : -1;
      exportsFound.push({
        name: nameTok.value,
        kind: "function",
        signature: parseParamSignature(tokens, open, close),
      });
      return { nextIdx: close > 0 ? close + 1 : i + 2, exportsFound, reExports };
    }
  }

  if (tokens[i].value === "class") {
    const nameTok = tokens[i + 1];
    if (nameTok?.type === "ident") {
      exportsFound.push({ name: nameTok.value, kind: "class", signature: "class" });
      return { nextIdx: i + 2, exportsFound, reExports };
    }
  }

  if (tokens[i].value === "const" || tokens[i].value === "let" || tokens[i].value === "var") {
    const declKind = tokens[i].value;
    const nameTok = tokens[i + 1];
    if (nameTok?.type === "ident") {
      let kind = declKind;
      let signature = declKind;
      if (tokens[i + 2]?.value === "=") {
        const rhs = tokens[i + 3];
        if (rhs?.value === "async" && tokens[i + 4]?.value === "(") {
          const close = findMatchingClose(tokens, i + 4, "(", ")");
          if (close > 0 && tokens[close + 1]?.value === "=>") {
            kind = "async_function";
            signature = parseParamSignature(tokens, i + 4, close);
          }
        } else if (rhs?.value === "(") {
          const close = findMatchingClose(tokens, i + 3, "(", ")");
          if (close > 0 && tokens[close + 1]?.value === "=>") {
            kind = "function";
            signature = parseParamSignature(tokens, i + 3, close);
          }
        } else if (rhs?.type === "ident" && tokens[i + 4]?.value === "=>") {
          kind = "function";
          signature = `(${rhs.value})`;
        } else if (rhs?.value === "function") {
          const open = tokens[i + 4]?.value === "(" ? i + 4 : i + 5;
          const close = tokens[open]?.value === "(" ? findMatchingClose(tokens, open, "(", ")") : -1;
          kind = "function";
          signature = parseParamSignature(tokens, open, close);
        }
      }
      exportsFound.push({ name: nameTok.value, kind, signature });
      return { nextIdx: i + 2, exportsFound, reExports };
    }
  }

  if (tokens[i].value === "{") {
    const close = findMatchingClose(tokens, i, "{", "}");
    if (close !== -1) {
      const names = [];
      let k = i + 1;
      while (k < close) {
        if (tokens[k].type === "ident" || tokens[k].type === "keyword") {
          const orig = tokens[k].value;
          if (tokens[k + 1]?.value === "as" && (tokens[k + 2]?.type === "ident" || tokens[k + 2]?.type === "keyword")) {
            names.push({ orig, exported: tokens[k + 2].value });
            k += 3;
            continue;
          }
          names.push({ orig, exported: orig });
        }
        k += 1;
      }
      if (tokens[close + 1]?.value === "from" && tokens[close + 2]?.type === "string") {
        const spec = resolveImportTarget(relPath, unquoteString(tokens[close + 2].value));
        reExports.push({
          source: spec,
          names: names.map((n) => n.orig).sort(),
          namespace: false,
        });
        for (const n of names) {
          exportsFound.push({ name: n.exported, kind: "reexport", signature: `from:${spec}:${n.orig}` });
        }
        return { nextIdx: close + 3, exportsFound, reExports };
      }
      for (const n of names) {
        exportsFound.push({ name: n.exported, kind: "named", signature: `export:${n.exported}` });
      }
      return { nextIdx: close + 1, exportsFound, reExports };
    }
  }

  if (tokens[i].value === "*" && tokens[i + 1]?.value === "from" && tokens[i + 2]?.type === "string") {
    const spec = resolveImportTarget(relPath, unquoteString(tokens[i + 2].value));
    reExports.push({ source: spec, names: [], namespace: true });
    exportsFound.push({ name: `*:${spec}`, kind: "reexport_all", signature: `from:${spec}:*` });
    return { nextIdx: i + 3, exportsFound, reExports };
  }

  return { nextIdx: i + 1, exportsFound, reExports };
}

// Extract named/default functions, block & expression arrow functions, and class/object methods.
function extractFunctions(tokens) {
  const functions = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    // function foo(...) { ... } OR export default function(...) { ... }
    if (t.value === "function") {
      let fnName = null;
      let parenIdx = -1;
      if (tokens[i + 1]?.type === "ident" && tokens[i + 2]?.value === "(") {
        fnName = tokens[i + 1].value;
        parenIdx = i + 2;
      } else if (tokens[i + 1]?.value === "(" && (tokens[i - 1]?.value === "default" || (tokens[i - 1]?.value === "async" && tokens[i - 2]?.value === "default"))) {
        fnName = "default";
        parenIdx = i + 1;
      }
      if (fnName && parenIdx !== -1) {
        const closeParen = findMatchingClose(tokens, parenIdx, "(", ")");
        if (closeParen !== -1 && tokens[closeParen + 1]?.value === "{") {
          const closeBrace = findMatchingClose(tokens, closeParen + 1, "{", "}");
          if (closeBrace !== -1) {
            functions.push({
              name: fnName,
              line: t.line,
              bodyStart: closeParen + 2,
              bodyEnd: closeBrace,
              tokens: tokens.slice(closeParen + 2, closeBrace),
            });
          }
        }
      }
      continue;
    }
    // const foo = (async)? (...) => { ... }  OR  const foo = (async)? x => expr
    if ((t.value === "const" || t.value === "let" || t.value === "var") && tokens[i + 1]?.type === "ident" && tokens[i + 2]?.value === "=") {
      let k = i + 3;
      if (tokens[k]?.value === "async") k += 1;
      let arrowIdx = -1;
      if (tokens[k]?.value === "(") {
        const closeParen = findMatchingClose(tokens, k, "(", ")");
        if (closeParen !== -1 && tokens[closeParen + 1]?.value === "=>") arrowIdx = closeParen + 1;
      } else if (tokens[k]?.type === "ident" && tokens[k + 1]?.value === "=>") {
        arrowIdx = k + 1;
      }
      if (arrowIdx !== -1) {
        if (tokens[arrowIdx + 1]?.value === "{") {
          const closeBrace = findMatchingClose(tokens, arrowIdx + 1, "{", "}");
          if (closeBrace !== -1) {
            functions.push({
              name: tokens[i + 1].value,
              line: t.line,
              bodyStart: arrowIdx + 2,
              bodyEnd: closeBrace,
              tokens: tokens.slice(arrowIdx + 2, closeBrace),
            });
          }
        } else if (arrowIdx + 1 < tokens.length) {
          // Expression-body arrow function: wrap expression in synthetic `return <expr>;` tokens.
          let end = arrowIdx + 1;
          let depth = 0;
          while (end < tokens.length) {
            const v = tokens[end].value;
            if (v === "(" || v === "[" || v === "{") depth += 1;
            else if (v === ")" || v === "]" || v === "}") {
              if (depth === 0) break;
              depth -= 1;
            } else if (depth === 0 && (v === ";" || v === ",")) {
              break;
            }
            if (depth === 0 && end > arrowIdx + 1 && tokens[end].line > tokens[end - 1].line) break;
            end += 1;
          }
          const exprToks = tokens.slice(arrowIdx + 1, end);
          if (exprToks.length > 0) {
            functions.push({
              name: tokens[i + 1].value,
              line: t.line,
              bodyStart: arrowIdx + 1,
              bodyEnd: end,
              tokens: [{ type: "keyword", value: "return", start: exprToks[0].start, end: exprToks[0].start, line: exprToks[0].line }, ...exprToks],
            });
          }
        }
      }
      continue;
    }
    // Class / object method shorthand: `methodName(...) { ... }` (excluding control-flow keywords and `function`)
    if (
      t.type === "ident" &&
      tokens[i + 1]?.value === "(" &&
      tokens[i - 1]?.value !== "function" &&
      tokens[i - 1]?.value !== "." &&
      tokens[i - 1]?.value !== "new"
    ) {
      const closeParen = findMatchingClose(tokens, i + 1, "(", ")");
      if (closeParen !== -1 && tokens[closeParen + 1]?.value === "{") {
        const prev = tokens[i - 1]?.value;
        const isMethodContext =
          !prev || prev === "{" || prev === ";" || prev === "," || prev === "}" || prev === "async" || prev === "static" || prev === "get" || prev === "set";
        if (isMethodContext) {
          const closeBrace = findMatchingClose(tokens, closeParen + 1, "{", "}");
          if (closeBrace !== -1) {
            functions.push({
              name: t.value,
              line: t.line,
              bodyStart: closeParen + 2,
              bodyEnd: closeBrace,
              tokens: tokens.slice(closeParen + 2, closeBrace),
            });
          }
        }
      }
    }
  }
  return functions;
}

// Static evaluator for boolean tautologies and contradictions in guard conditions (with 1-hop const propagation).
export function evaluateConditionTautology(exprTokens, constBindings = new Map()) {
  if (!Array.isArray(exprTokens) || exprTokens.length === 0) {
    return { status: "dynamic", reason: null };
  }

  // Strip balanced outer parentheses
  let toks = exprTokens;
  while (
    toks.length >= 2 &&
    toks[0].value === "(" &&
    findMatchingClose(toks, 0, "(", ")") === toks.length - 1
  ) {
    toks = toks.slice(1, -1);
  }
  if (toks.length === 0) return { status: "dynamic", reason: null };

  // Split by top-level ||
  const orParts = splitTopLevelOp(toks, "||");
  if (orParts.length > 1) {
    const evals = orParts.map((part) => evaluateConditionTautology(part, constBindings));
    if (evals.some((e) => e.status === "always_true")) {
      return { status: "always_true", reason: "tautology_short_circuit" };
    }
    if (evals.every((e) => e.status === "always_false")) {
      return { status: "always_false", reason: "contradiction_short_circuit" };
    }
    return { status: "dynamic", reason: null };
  }

  // Split by top-level &&
  const andParts = splitTopLevelOp(toks, "&&");
  if (andParts.length > 1) {
    const evals = andParts.map((part) => evaluateConditionTautology(part, constBindings));
    if (evals.some((e) => e.status === "always_false")) {
      return { status: "always_false", reason: "contradiction_short_circuit" };
    }
    if (evals.every((e) => e.status === "always_true")) {
      return { status: "always_true", reason: "tautology_short_circuit" };
    }
    return { status: "dynamic", reason: null };
  }

  // Unary negation !expr
  if (toks[0].value === "!") {
    const inner = evaluateConditionTautology(toks.slice(1), constBindings);
    if (inner.status === "always_true") return { status: "always_false", reason: "negated_tautology" };
    if (inner.status === "always_false") return { status: "always_true", reason: "negated_contradiction" };
    return { status: "dynamic", reason: null };
  }

  // Single literal or local const binding
  if (toks.length === 1) {
    const t = toks[0];
    if (t.value === "true") return { status: "always_true", reason: "literal_true" };
    if (t.value === "false" || t.value === "null" || t.value === "undefined") {
      return { status: "always_false", reason: "literal_false" };
    }
    if (t.type === "number") {
      const n = Number(t.value.replace(/_/g, ""));
      if (!Number.isNaN(n)) return { status: n !== 0 ? "always_true" : "always_false", reason: "literal_number" };
    }
    if (t.type === "string") {
      return {
        status: unquoteString(t.value).length > 0 ? "always_true" : "always_false",
        reason: "literal_string",
      };
    }
    if (t.type === "ident" && constBindings.has(t.value)) {
      const bound = constBindings.get(t.value);
      if (bound === true) return { status: "always_true", reason: "const_propagated_true" };
      if (bound === false) return { status: "always_false", reason: "const_propagated_false" };
    }
  }

  // Top-level equality/inequality comparison: a === a, 1 === 1, 'x' !== 'x'
  const eqIdx = findTopLevelOp(toks, new Set(["===", "==", "!==", "!="]));
  if (eqIdx > 0 && eqIdx < toks.length - 1) {
    const lhs = toks.slice(0, eqIdx).map((t) => resolveConstToken(t, constBindings));
    const rhs = toks.slice(eqIdx + 1).map((t) => resolveConstToken(t, constBindings));
    const op = toks[eqIdx].value;
    const sameExpr = lhs.length === rhs.length && lhs.every((v, idx) => v === rhs[idx]);
    if (sameExpr) {
      return op === "===" || op === "=="
        ? { status: "always_true", reason: "reflexive_equality" }
        : { status: "always_false", reason: "reflexive_inequality" };
    }
    if (lhs.length === 1 && rhs.length === 1 && isConstLiteralRepr(lhs[0]) && isConstLiteralRepr(rhs[0])) {
      const equal = lhs[0] === rhs[0];
      const truth = op === "===" || op === "==" ? equal : !equal;
      return { status: truth ? "always_true" : "always_false", reason: "constant_comparison" };
    }
  }

  return { status: "dynamic", reason: null };
}

function resolveConstToken(tok, constBindings) {
  if (tok.type === "ident" && constBindings.has(tok.value)) {
    return `lit:${JSON.stringify(constBindings.get(tok.value))}`;
  }
  if (tok.type === "number") return `lit:${Number(tok.value.replace(/_/g, ""))}`;
  if (tok.type === "string") return `lit:${JSON.stringify(unquoteString(tok.value))}`;
  if (tok.value === "true" || tok.value === "false" || tok.value === "null") return `lit:${tok.value}`;
  return `tok:${tok.value}`;
}

function isConstLiteralRepr(repr) {
  return repr.startsWith("lit:");
}

function splitTopLevelOp(tokens, opValue) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === "(" || v === "[" || v === "{") depth += 1;
    else if (v === ")" || v === "]" || v === "}") depth -= 1;
    else if (depth === 0 && v === opValue) {
      parts.push(tokens.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(tokens.slice(start));
  return parts;
}

function findTopLevelOp(tokens, opSet) {
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === "(" || v === "[" || v === "{") depth += 1;
    else if (v === ")" || v === "]" || v === "}") depth -= 1;
    else if (depth === 0 && opSet.has(v)) return i;
  }
  return -1;
}

function collectLocalConstBindings(tokens) {
  const bindings = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].value === "const" && tokens[i + 1]?.type === "ident" && tokens[i + 2]?.value === "=") {
      const name = tokens[i + 1].value;
      const rhs = tokens[i + 3];
      const after = tokens[i + 4];
      if (!rhs) continue;
      if (!after || after.value === ";" || after.line > rhs.line) {
        if (rhs.value === "true") bindings.set(name, true);
        else if (rhs.value === "false") bindings.set(name, false);
        else if (rhs.type === "number") bindings.set(name, Number(rhs.value.replace(/_/g, "")));
        else if (rhs.type === "string") bindings.set(name, unquoteString(rhs.value));
      } else if (rhs.value === "!" && after.value === "false") {
        bindings.set(name, true);
      } else if (rhs.value === "!" && after.value === "true") {
        bindings.set(name, false);
      }
    }
  }
  return bindings;
}

function detectGuardKindsInTokens(tokens, helperGuardMap = new Map()) {
  const kinds = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (t.value === "timingSafeEqual") kinds.add("timing_safe");
    if (AUTH_VERIFY_IDENT.test(t.value)) kinds.add("auth_verify");
    if (EXPIRY_IDENT.test(t.value)) {
      const prev = tokens[i - 1];
      const hasCmp =
        (next && /^(?:<=?|>=?|===?|!==?)$/.test(next.value)) ||
        (prev && /^(?:<=?|>=?|===?|!==?)$/.test(prev.value)) ||
        t.value === "isExpired";
      if (hasCmp) kinds.add("expiry_check");
    }
    if (t.value === "!" && next && TOKEN_VAR_IDENT.test(next.value)) {
      kinds.add("empty_token_guard");
    }
    if (TOKEN_VAR_IDENT.test(t.value) && next?.value === "." && tokens[i + 2]?.value === "length") {
      kinds.add("empty_token_guard");
    }
    if (LOCK_IDENT.test(t.value)) kinds.add("file_lock");
    if (t.value === "openSync" && next?.value === "(") {
      const close = findMatchingClose(tokens, i + 1, "(", ")");
      if (close > i + 1) {
        for (let k = i + 2; k < close; k += 1) {
          if (tokens[k].type === "string" && unquoteString(tokens[k].value).includes("wx")) {
            kinds.add("file_lock");
          }
        }
      }
    }
    if (/legacy|deprecated/i.test(t.value)) kinds.add("legacy_compat");
    // 1-hop helper summary propagation: calling a verified helper that enforces guards
    if (t.type === "ident" && next?.value === "(" && helperGuardMap.has(t.value)) {
      const helperInfo = helperGuardMap.get(t.value);
      if (helperInfo.enforcing) {
        for (const k of helperInfo.kinds) kinds.add(k);
      }
    }
  }
  return Array.from(kinds);
}

function blockTerminatesReject(blockTokens) {
  if (!blockTokens || blockTokens.length === 0) return false;
  for (let i = 0; i < blockTokens.length; i += 1) {
    const v = blockTokens[i].value;
    if (v === "throw") return true;
    if (v === "return") {
      const arg = blockTokens[i + 1];
      if (!arg || arg.value === ";" || arg.value === "false" || arg.value === "null" || arg.value === "undefined") {
        return true;
      }
      // return { ok: false } or return { allowed: false }
      if (arg.value === "{") {
        const close = findMatchingClose(blockTokens, i + 1, "{", "}");
        const slice = close > i + 1 ? blockTokens.slice(i + 2, close) : [];
        if (slice.some((t) => t.value === "false" || (t.type === "string" && /deny|reject|error|fail|unauth/i.test(t.value)))) {
          return true;
        }
      }
      // return res.status(401)...
      if (blockTokens.slice(i + 1, i + 8).some((t) => t.type === "number" && (t.value === "401" || t.value === "403"))) {
        return true;
      }
    }
  }
  return false;
}

function blockAlwaysReturnsTruthy(blockTokens) {
  if (!blockTokens || blockTokens.length === 0) return false;
  // Detect stub/weakened helper like `{ return true; }` or `{ /* empty */ }`
  let meaningful = 0;
  let sawTrueReturn = false;
  for (let i = 0; i < blockTokens.length; i += 1) {
    const v = blockTokens[i].value;
    if (v === ";") continue;
    meaningful += 1;
    if (v === "return" && blockTokens[i + 1]?.value === "true") {
      sawTrueReturn = true;
    }
  }
  return sawTrueReturn && meaningful <= 3;
}

function blockHasPositiveSink(stmtTokens) {
  for (let i = 0; i < stmtTokens.length; i += 1) {
    const t = stmtTokens[i];
    if (t.value === "return") {
      const arg = stmtTokens[i + 1];
      if (arg && arg.value !== ";" && arg.value !== "false" && arg.value !== "null" && arg.value !== "undefined") {
        return true;
      }
    }
    if (t.type === "ident" && SINK_CALL_IDENT.test(t.value) && stmtTokens[i + 1]?.value === "(") {
      return true;
    }
  }
  return false;
}

function splitTopLevelStatements(bodyTokens) {
  const stmts = [];
  let i = 0;
  while (i < bodyTokens.length) {
    const t = bodyTokens[i];
    if (t.value === ";") {
      i += 1;
      continue;
    }
    if (t.value === "if" && bodyTokens[i + 1]?.value === "(") {
      const closeCond = findMatchingClose(bodyTokens, i + 1, "(", ")");
      if (closeCond === -1) break;
      const condTokens = bodyTokens.slice(i + 2, closeCond);
      let thenStart = closeCond + 1;
      let thenEnd;
      let thenTokens;
      if (bodyTokens[thenStart]?.value === "{") {
        const closeThen = findMatchingClose(bodyTokens, thenStart, "{", "}");
        if (closeThen === -1) break;
        thenTokens = bodyTokens.slice(thenStart + 1, closeThen);
        thenEnd = closeThen + 1;
      } else {
        let k = thenStart;
        while (k < bodyTokens.length && bodyTokens[k].value !== ";" && bodyTokens[k].line === bodyTokens[thenStart].line) {
          k += 1;
        }
        thenTokens = bodyTokens.slice(thenStart, k);
        thenEnd = bodyTokens[k]?.value === ";" ? k + 1 : k;
      }
      let elseTokens = null;
      let nextIdx = thenEnd;
      if (bodyTokens[thenEnd]?.value === "else") {
        const elseStart = thenEnd + 1;
        if (bodyTokens[elseStart]?.value === "{") {
          const closeElse = findMatchingClose(bodyTokens, elseStart, "{", "}");
          if (closeElse !== -1) {
            elseTokens = bodyTokens.slice(elseStart + 1, closeElse);
            nextIdx = closeElse + 1;
          }
        } else {
          let k = elseStart;
          while (k < bodyTokens.length && bodyTokens[k].value !== ";" && bodyTokens[k].line === bodyTokens[elseStart].line) {
            k += 1;
          }
          elseTokens = bodyTokens.slice(elseStart, k);
          nextIdx = bodyTokens[k]?.value === ";" ? k + 1 : k;
        }
      }
      stmts.push({ kind: "if", line: t.line, condTokens, thenTokens, elseTokens });
      i = nextIdx;
      continue;
    }

    if (t.value === "try" && bodyTokens[i + 1]?.value === "{") {
      const closeTry = findMatchingClose(bodyTokens, i + 1, "{", "}");
      if (closeTry === -1) break;
      const tryTokens = bodyTokens.slice(i + 2, closeTry);
      let nextIdx = closeTry + 1;
      let catchTokens = null;
      if (bodyTokens[nextIdx]?.value === "catch") {
        let k = nextIdx + 1;
        if (bodyTokens[k]?.value === "(") {
          const closeParam = findMatchingClose(bodyTokens, k, "(", ")");
          if (closeParam !== -1) k = closeParam + 1;
        }
        if (bodyTokens[k]?.value === "{") {
          const closeCatch = findMatchingClose(bodyTokens, k, "{", "}");
          if (closeCatch !== -1) {
            catchTokens = bodyTokens.slice(k + 1, closeCatch);
            nextIdx = closeCatch + 1;
          }
        }
      }
      if (bodyTokens[nextIdx]?.value === "finally" && bodyTokens[nextIdx + 1]?.value === "{") {
        const closeFin = findMatchingClose(bodyTokens, nextIdx + 1, "{", "}");
        if (closeFin !== -1) nextIdx = closeFin + 1;
      }
      stmts.push({ kind: "try", line: t.line, tryTokens, catchTokens });
      i = nextIdx;
      continue;
    }

    // Generic statement up to `;` or line break at brace depth 0
    const start = i;
    let depth = 0;
    while (i < bodyTokens.length) {
      const v = bodyTokens[i].value;
      if (v === "(" || v === "[" || v === "{") depth += 1;
      else if (v === ")" || v === "]" || v === "}") depth -= 1;
      else if (depth === 0 && v === ";") {
        i += 1;
        break;
      }
      if (depth === 0 && i > start && bodyTokens[i].line > bodyTokens[i - 1].line && (v === "if" || v === "try" || v === "return" || v === "throw" || v === "const" || v === "let")) {
        break;
      }
      i += 1;
    }
    stmts.push({ kind: "stmt", line: t.line, tokens: bodyTokens.slice(start, i) });
  }
  return stmts;
}

// Compute exact CFG dominator sets via fixed-point iteration:
// Dom(ENTRY) = {ENTRY}; Dom(n) = {n} U (Intersect_{p in pred(n)} Dom(p))
export function computeDominators(nodes, edges, entryId = 0) {
  const preds = new Map();
  for (const id of nodes) preds.set(id, []);
  for (const [u, v] of edges) {
    if (preds.has(v)) preds.get(v).push(u);
  }
  // Compute reachable nodes from entry
  const succs = new Map();
  for (const id of nodes) succs.set(id, []);
  for (const [u, v] of edges) {
    if (succs.has(u)) succs.get(u).push(v);
  }
  const reachable = new Set();
  const queue = [entryId];
  reachable.add(entryId);
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const nxt of succs.get(cur) || []) {
      if (!reachable.has(nxt)) {
        reachable.add(nxt);
        queue.push(nxt);
      }
    }
  }

  const dom = new Map();
  for (const id of reachable) {
    dom.set(id, id === entryId ? new Set([entryId]) : new Set(reachable));
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const id of reachable) {
      if (id === entryId) continue;
      const rPreds = (preds.get(id) || []).filter((p) => reachable.has(p));
      if (rPreds.length === 0) continue;
      const nextDom = new Set(dom.get(rPreds[0]));
      for (let i = 1; i < rPreds.length; i += 1) {
        const pDom = dom.get(rPreds[i]);
        for (const x of nextDom) {
          if (!pDom.has(x)) nextDom.delete(x);
        }
      }
      nextDom.add(id);
      const prevDom = dom.get(id);
      if (nextDom.size !== prevDom.size || [...nextDom].some((x) => !prevDom.has(x))) {
        dom.set(id, nextDom);
        changed = true;
      }
    }
  }

  return { dom, reachable };
}

// Build function-level CFG and extract dominating security guards + bypass anomalies.
function analyzeFunctionCfg(fnRecord, helperGuardMap = new Map()) {
  const constBindings = collectLocalConstBindings(fnRecord.tokens);
  const stmts = splitTopLevelStatements(fnRecord.tokens);
  const nodes = [0]; // 0 = ENTRY
  const edges = [];
  const nodeMeta = new Map([[0, { kind: "entry", guards: [], isSink: false }]]);
  const anomalies = [];
  let nextId = 1;
  let frontier = [0];

  function addNode(meta) {
    const id = nextId;
    nextId += 1;
    nodes.push(id);
    nodeMeta.set(id, meta);
    return id;
  }

  function linkFrom(sources, target) {
    for (const src of sources) edges.push([src, target]);
  }

  for (const stmt of stmts) {
    if (frontier.length === 0) break;

    if (stmt.kind === "if") {
      const condGuards = detectGuardKindsInTokens(stmt.condTokens, helperGuardMap);
      const condEval = evaluateConditionTautology(stmt.condTokens, constBindings);
      const thenRejects = blockTerminatesReject(stmt.thenTokens);
      const elseRejects = stmt.elseTokens ? blockTerminatesReject(stmt.elseTokens) : false;
      const thenIsSink = blockHasPositiveSink(stmt.thenTokens);
      const elseIsSink = stmt.elseTokens ? blockHasPositiveSink(stmt.elseTokens) : false;

      // Detect short-circuit bypasses regardless of whether a guard name is still syntactically present.
      if (condGuards.length > 0) {
        if (condEval.status === "always_true") {
          anomalies.push({
            kind: "tautology_short_circuit",
            functionName: fnRecord.name,
            line: stmt.line,
            guards: condGuards,
            reason: condEval.reason,
          });
        } else if (condEval.status === "always_false") {
          anomalies.push({
            kind: "contradiction_short_circuit",
            functionName: fnRecord.name,
            line: stmt.line,
            guards: condGuards,
            reason: condEval.reason,
          });
        } else if (!thenRejects && !elseRejects && !thenIsSink && !elseIsSink) {
          // Guard checked in `if (!verify(t)) { console.log('skip'); }` without terminating!
          anomalies.push({
            kind: "non_blocking_guard",
            functionName: fnRecord.name,
            line: stmt.line,
            guards: condGuards,
            reason: "guard_branch_does_not_terminate",
          });
        }
      } else if (condEval.status === "always_true" && thenIsSink) {
        anomalies.push({
          kind: "tautology_short_circuit",
          functionName: fnRecord.name,
          line: stmt.line,
          guards: [],
          reason: condEval.reason,
        });
      }

      const condActiveGuards =
        condEval.status === "dynamic" && (thenRejects || elseRejects || thenIsSink || elseIsSink)
          ? condGuards
          : [];

      const condId = addNode({ kind: "if_cond", line: stmt.line, guards: condActiveGuards, isSink: false });
      linkFrom(frontier, condId);

      const nextFrontier = [];

      // Then branch: reachable unless condition is statically always_false
      if (condEval.status !== "always_false") {
        const thenGuards = detectGuardKindsInTokens(stmt.thenTokens, helperGuardMap);
        const thenId = addNode({
          kind: "then",
          line: stmt.line,
          guards: thenGuards,
          isSink: thenIsSink,
        });
        edges.push([condId, thenId]);
        if (!thenRejects && !stmt.thenTokens.some((t) => t.value === "return" || t.value === "throw")) {
          nextFrontier.push(thenId);
        }
      }

      // Else / fallthrough branch: reachable unless condition is statically always_true
      if (condEval.status !== "always_true") {
        if (stmt.elseTokens) {
          const elseGuards = detectGuardKindsInTokens(stmt.elseTokens, helperGuardMap);
          const elseId = addNode({
            kind: "else",
            line: stmt.line,
            guards: elseGuards,
            isSink: elseIsSink,
          });
          edges.push([condId, elseId]);
          if (!elseRejects && !stmt.elseTokens.some((t) => t.value === "return" || t.value === "throw")) {
            nextFrontier.push(elseId);
          }
        } else {
          // Fallthrough path when then-branch is not taken
          const fallId = addNode({
            kind: "fallthrough",
            line: stmt.line,
            guards: thenRejects && condEval.status === "dynamic" ? condGuards : [],
            isSink: false,
          });
          edges.push([condId, fallId]);
          nextFrontier.push(fallId);
        }
      }

      frontier = nextFrontier;
      continue;
    }

    if (stmt.kind === "try") {
      const catchTokens = stmt.catchTokens || [];
      const nonSemiCatch = catchTokens.filter((t) => t.value !== ";");
      const swallowed = Boolean(stmt.catchTokens) && (nonSemiCatch.length === 0 || blockAlwaysReturnsTruthy(catchTokens));
      if (swallowed) {
        anomalies.push({
          kind: "swallowed_catch",
          functionName: fnRecord.name,
          line: stmt.line,
          guards: ["error_boundary"],
          reason: nonSemiCatch.length === 0 ? "empty_catch_block" : "catch_returns_true",
        });
      }
      const tryGuards = detectGuardKindsInTokens(stmt.tryTokens, helperGuardMap);
      if (!swallowed && stmt.catchTokens) tryGuards.push("error_boundary");
      const tryTerminates = stmt.tryTokens.some((t) => t.value === "return" || t.value === "throw");
      const tryId = addNode({
        kind: "try",
        line: stmt.line,
        guards: tryGuards,
        isSink: blockHasPositiveSink(stmt.tryTokens),
      });
      linkFrom(frontier, tryId);

      const nextFrontier = [];
      if (!tryTerminates) nextFrontier.push(tryId);

      if (stmt.catchTokens) {
        const catchGuards = detectGuardKindsInTokens(catchTokens, helperGuardMap);
        const catchTerminates = catchTokens.some((t) => t.value === "return" || t.value === "throw");
        const catchId = addNode({
          kind: "catch",
          line: stmt.line,
          guards: catchGuards,
          isSink: blockHasPositiveSink(catchTokens),
        });
        linkFrom(frontier, catchId);
        if (!catchTerminates) nextFrontier.push(catchId);
      }
      frontier = nextFrontier;
      continue;
    }

    // Generic statement
    const stmtGuards = detectGuardKindsInTokens(stmt.tokens, helperGuardMap);
    // Direct return of a guard expression (e.g. `return timingSafeEqual(a, b);` or `return verifyToken(t);`)
    const isDirectGuardReturn =
      stmt.tokens[0]?.value === "return" && stmtGuards.length > 0 && evaluateConditionTautology(stmt.tokens.slice(1), constBindings).status === "dynamic";
    const isTautologyReturn =
      stmt.tokens[0]?.value === "return" && stmtGuards.length > 0 && evaluateConditionTautology(stmt.tokens.slice(1), constBindings).status !== "dynamic";
    if (isTautologyReturn) {
      anomalies.push({
        kind: "tautology_short_circuit",
        functionName: fnRecord.name,
        line: stmt.line,
        guards: stmtGuards,
        reason: "short_circuited_guard_return",
      });
    }

    // Check if calling a weakened helper (a helper that exists in helperGuardMap with weakened=true)
    for (let k = 0; k < stmt.tokens.length; k += 1) {
      const tk = stmt.tokens[k];
      if (tk.type === "ident" && stmt.tokens[k + 1]?.value === "(" && helperGuardMap.has(tk.value)) {
        const info = helperGuardMap.get(tk.value);
        if (info.weakened) {
          anomalies.push({
            kind: "weakened_helper_guard",
            functionName: fnRecord.name,
            line: stmt.line,
            guards: info.kinds.length > 0 ? info.kinds : ["auth_verify"],
            reason: `helper_${tk.value}_always_passes`,
          });
        }
      }
    }

    const isSink = blockHasPositiveSink(stmt.tokens);
    const id = addNode({
      kind: isDirectGuardReturn ? "guard_return" : "stmt",
      line: stmt.line,
      guards: isTautologyReturn ? [] : stmtGuards,
      isSink,
    });
    linkFrom(frontier, id);
    if (stmt.tokens[0]?.value === "return" || stmt.tokens[0]?.value === "throw") {
      frontier = [];
    } else {
      frontier = [id];
    }
  }

  const exitId = addNode({ kind: "exit", guards: [], isSink: false });
  linkFrom(frontier, exitId);

  const { dom, reachable } = computeDominators(nodes, edges, 0);
  const sinkIds = nodes.filter((id) => reachable.has(id) && nodeMeta.get(id)?.isSink);
  const targetSinks = sinkIds.length > 0 ? sinkIds : reachable.has(exitId) ? [exitId] : [];

  // A guard dominates the function iff it sits on a CFG node that dominates EVERY reachable positive sink.
  const dominatingGuards = new Set();
  if (targetSinks.length > 0) {
    const commonDom = new Set(dom.get(targetSinks[0]) || []);
    for (let i = 1; i < targetSinks.length; i += 1) {
      const sDom = dom.get(targetSinks[i]) || new Set();
      for (const n of commonDom) {
        if (!sDom.has(n)) commonDom.delete(n);
      }
    }
    for (const domNodeId of commonDom) {
      const meta = nodeMeta.get(domNodeId);
      if (meta?.guards) {
        for (const g of meta.guards) dominatingGuards.add(g);
      }
    }
  }

  return {
    name: fnRecord.name,
    line: fnRecord.line,
    dominatingGuards: Array.from(dominatingGuards).sort(),
    anomalies,
    alwaysTrueStub: blockAlwaysReturnsTruthy(fnRecord.tokens),
  };
}

// Build helper summary map and reuse direct CFG analyses when a function does not call any helper.
function analyzeAllFunctions(functionsToAnalyze, rawFunctions) {
  const helperMap = new Map();
  const directResults = new Map();
  for (const fn of rawFunctions) {
    const directAnalysis = analyzeFunctionCfg(fn, new Map());
    directResults.set(fn, directAnalysis);
    const directKinds = detectGuardKindsInTokens(fn.tokens, new Map());
    const hasGuard = directAnalysis.dominatingGuards.length > 0;
    const weakened =
      directAnalysis.alwaysTrueStub ||
      directAnalysis.anomalies.some((a) => a.kind === "tautology_short_circuit" || a.kind === "contradiction_short_circuit");
    if (hasGuard || weakened) {
      helperMap.set(fn.name, {
        enforcing: hasGuard && !weakened,
        weakened,
        kinds: hasGuard ? directAnalysis.dominatingGuards : directKinds,
      });
    }
  }
  if (helperMap.size === 0) {
    return functionsToAnalyze.map((fn) => directResults.get(fn) ?? analyzeFunctionCfg(fn, helperMap));
  }
  return functionsToAnalyze.map((fn) => {
    // Only re-analyze when the function body actually calls a tracked security/weakened helper.
    let callsTrackedHelper = false;
    for (let i = 0; i < fn.tokens.length; i += 1) {
      const t = fn.tokens[i];
      if (t.type === "ident" && fn.tokens[i + 1]?.value === "(" && helperMap.has(t.value)) {
        callsTrackedHelper = true;
        break;
      }
    }
    if (!callsTrackedHelper && directResults.has(fn)) {
      return directResults.get(fn);
    }
    return analyzeFunctionCfg(fn, helperMap);
  });
}

// Extract full Semantic Scope S(file) = (path, Sigma_pub, Imports, E_u, abiDigest, functions/guards).
export function extractSemanticScope(filePath, source, { language = "auto" } = {}) {
  const relPath = normalizeRelPath(filePath);
  const lang =
    language !== "auto"
      ? language
      : relPath.endsWith(".py")
        ? "python"
        : "js";

  if (lang === "python") {
    return extractPythonScope(relPath, String(source ?? ""));
  }

  const text = String(source ?? "");
  const tokens = tokenizeJs(text);
  const exportsRaw = [];
  const imports = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.value === "import" && tokens[i + 1]?.value !== "(") {
      const parsed = parseImportStatement(tokens, i, relPath);
      if (parsed.record) imports.push(parsed.record);
      i = Math.max(i, parsed.nextIdx - 1);
      continue;
    }
    if (t.value === "import" && tokens[i + 1]?.value === "(" && tokens[i + 2]?.type === "string") {
      imports.push({
        source: resolveImportTarget(relPath, unquoteString(tokens[i + 2].value)),
        names: [],
        namespace: true,
      });
      continue;
    }
    if (t.value === "export") {
      const parsed = parseExportStatement(tokens, i, relPath);
      for (const e of parsed.exportsFound) exportsRaw.push(e);
      for (const r of parsed.reExports) imports.push(r);
      i = Math.max(i, parsed.nextIdx - 1);
    }
  }

  const exportByName = new Map();
  for (const exp of exportsRaw) {
    exportByName.set(exp.name, {
      name: exp.name,
      kind: exp.kind,
      signature: exp.signature,
      abiHash: sha256(`${exp.kind}:${exp.name}:${exp.signature}`),
    });
  }
  const exportsList = Array.from(exportByName.values()).sort((a, b) => a.name.localeCompare(b.name));
  const abiDigest = sha256(canonicalJson(exportsList.map((e) => [e.name, e.kind, e.signature])));
  const effects = collectEffectsFromTokens(tokens, imports);

  const rawFunctions = extractFunctions(tokens);
  // Also analyze top-level script body as synthetic `<module>` function when top-level guards exist.
  const functionsToAnalyze =
    rawFunctions.length > 0
      ? rawFunctions
      : [{ name: "<module>", line: 1, bodyStart: 0, bodyEnd: tokens.length, tokens }];
  const analyzedFunctions = analyzeAllFunctions(functionsToAnalyze, rawFunctions);

  return {
    path: relPath,
    language: "js",
    exports: exportsList,
    imports,
    effects,
    abiDigest,
    functions: analyzedFunctions,
    guards: analyzedFunctions.flatMap((fn) =>
      fn.dominatingGuards.map((g) => ({ functionName: fn.name, line: fn.line, guard: g })),
    ),
  };
}

// Build forward & reverse import graph across parsed file scopes.
export function buildImportGraph(fileScopes) {
  const byPath = new Map();
  for (const scope of fileScopes) {
    byPath.set(normalizeRelPath(scope.path), scope);
  }
  const forward = new Map();
  const reverse = new Map();
  for (const p of byPath.keys()) {
    forward.set(p, []);
    reverse.set(p, []);
  }
  for (const [importer, scope] of byPath.entries()) {
    for (const imp of scope.imports || []) {
      let target = normalizeRelPath(imp.source || "");
      if (!byPath.has(target)) {
        for (const ext of [".mjs", ".js", ".ts", ".tsx", "/index.mjs", "/index.js"]) {
          if (byPath.has(`${target}${ext}`)) {
            target = `${target}${ext}`;
            break;
          }
        }
      }
      if (!byPath.has(target)) continue;
      const edge = { from: importer, to: target, names: imp.names || [], namespace: Boolean(imp.namespace) };
      forward.get(importer).push(edge);
      reverse.get(target).push(edge);
    }
  }
  return { byPath, forward, reverse };
}

function coversPath(a, b) {
  const na = normalizeRelPath(a);
  const nb = normalizeRelPath(b);
  return na === "." || na === nb || nb.startsWith(`${na}/`);
}

// Compute 4-component Product Lattice S(u) = (P_u, Sigma_pub(u), C_u, E_u).
export function computeUnitScope(unit, fileScopes, importGraph = null) {
  const graph = importGraph ?? buildImportGraph(fileScopes);
  const writeScope = (unit.writeScope || []).map(normalizeRelPath);
  const matchedFiles = new Set();
  for (const p of graph.byPath.keys()) {
    if (writeScope.some((w) => coversPath(w, p) || coversPath(p, w))) {
      matchedFiles.add(p);
    }
  }
  for (const w of writeScope) matchedFiles.add(w);

  const sigmaPub = new Set();
  const effects = new Set();
  const importedSymbols = new Set();

  for (const p of matchedFiles) {
    const sc = graph.byPath.get(p);
    if (!sc) continue;
    for (const exp of sc.exports) sigmaPub.add(`${p}::${exp.name}`);
    for (const eff of sc.effects) effects.add(eff);
    for (const edge of graph.forward.get(p) || []) {
      if (edge.namespace || edge.names.length === 0) {
        importedSymbols.add(`${edge.to}::*`);
      } else {
        for (const n of edge.names) importedSymbols.add(`${edge.to}::${n}`);
      }
    }
  }

  // Light Cone C_u: reverse BFS over files importing Sigma_pub(u)
  const lightCone = new Set(matchedFiles);
  const queue = Array.from(matchedFiles);
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const revEdge of graph.reverse.get(cur) || []) {
      const touchesPub =
        revEdge.namespace ||
        revEdge.names.length === 0 ||
        revEdge.names.some((n) => sigmaPub.has(`${cur}::${n}`));
      if (touchesPub && !lightCone.has(revEdge.from)) {
        lightCone.add(revEdge.from);
        queue.push(revEdge.from);
      }
    }
  }

  return {
    id: unit.id ?? "unit",
    P_u: Array.from(matchedFiles).sort(),
    Sigma_pub: Array.from(sigmaPub).sort(),
    Imports: Array.from(importedSymbols).sort(),
    C_u: Array.from(lightCone).sort(),
    E_u: Array.from(effects).sort(),
  };
}

function symbolSetOverlapsImports(sigmaPub, imports) {
  const shared = [];
  const impSet = new Set(imports);
  for (const sym of sigmaPub) {
    const sep = sym.indexOf("::");
    const file = sym.slice(0, sep);
    if (impSet.has(sym) || impSet.has(`${file}::*`)) {
      shared.push(sym);
    }
  }
  return shared;
}

// Semantic Orthogonality Predicate:
// u ⊥ v <=> (P_u ∩ P_v = ∅) ∧ (Sigma_pub(u) ∩ Imports(v) = ∅) ∧ (Sigma_pub(v) ∩ Imports(u) = ∅)
//           ∧ (E_u ∩ E_v ∩ {schema, lock} = ∅)
export function areScopesOrthogonal(scopeU, scopeV) {
  const reasons = [];
  const pathOverlap = scopeU.P_u.some((a) => scopeV.P_u.some((b) => coversPath(a, b) || coversPath(b, a)));
  if (pathOverlap) reasons.push("write_path_overlap");

  const uvSymbols = symbolSetOverlapsImports(scopeU.Sigma_pub, scopeV.Imports);
  const vuSymbols = symbolSetOverlapsImports(scopeV.Sigma_pub, scopeU.Imports);
  const sharedSymbols = Array.from(new Set([...uvSymbols, ...vuSymbols])).sort();
  if (sharedSymbols.length > 0) reasons.push("public_symbol_dependency");

  const effectsV = new Set(scopeV.E_u);
  const sharedCriticalEffects = scopeU.E_u.filter((e) => CRITICAL_EFFECTS.has(e) && effectsV.has(e));
  if (sharedCriticalEffects.length > 0) reasons.push("critical_effect_conflict");

  const orthogonal = reasons.length === 0;
  return {
    orthogonal,
    reasons,
    barrierRequired: !orthogonal && !pathOverlap,
    sharedSymbols,
    sharedCriticalEffects,
  };
}

// Oracle-Mediated Incremental Equivalence Cache (DR-02):
// If upstream node re-executed, passed its oracle, preserved its public ABI digest,
// and introduced no new schema/lock critical side effects, downstream dirty mark is discharged.
export function canDischargeUpstream(parentBeforeScope, parentAfterScope, oraclePassed) {
  if (oraclePassed !== true) return false;
  if (!parentBeforeScope || !parentAfterScope) return false;
  if (parentBeforeScope.abiDigest !== parentAfterScope.abiDigest) return false;
  const beforeEff = new Set(parentBeforeScope.effects || []);
  for (const eff of parentAfterScope.effects || []) {
    if (CRITICAL_EFFECTS.has(eff) && !beforeEff.has(eff)) return false;
  }
  return true;
}

function countNonEmptyLines(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  const norm = text.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  return lines.length > 1 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

export function computeDiffDigest({ targetPath, baselineContent, proposedContent }) {
  return sha256(
    canonicalJson({
      targetPath: normalizeRelPath(targetPath),
      baselineHash: sha256(String(baselineContent ?? "")),
      proposedHash: sha256(String(proposedContent ?? "")),
    }),
  );
}

// Dominator-based invariant circuit breaker comparing full baselineContent vs cumulative proposedContent.
export function analyzeDominatorCircuitBreaker({
  targetPath,
  baselineContent,
  proposedContent,
  deleteLinesThreshold = 25,
  sensitive = null,
  releaseToken = null,
  tokenSecret = null,
  usedTokenIds = null,
  usedTokenStorePath = null,
  nowMs = Date.now(),
} = {}) {
  const relPath = normalizeRelPath(targetPath);
  const baseText = String(baselineContent ?? "");
  const nextText = String(proposedContent ?? "");
  const diffDigest = computeDiffDigest({ targetPath: relPath, baselineContent: baseText, proposedContent: nextText });

  const baseScope = extractSemanticScope(relPath, baseText);
  const nextScope = extractSemanticScope(relPath, nextText);

  const violations = [];

  // 1. Compare dominating guards per function (deleting a guarded function is always a violation)
  const baseFnMap = new Map(baseScope.functions.map((f) => [f.name, f]));
  const nextFnMap = new Map(nextScope.functions.map((f) => [f.name, f]));

  for (const [fnName, baseFn] of baseFnMap.entries()) {
    const nextFn = nextFnMap.get(fnName);
    for (const guard of baseFn.dominatingGuards) {
      if (nextFn) {
        if (!nextFn.dominatingGuards.includes(guard)) {
          violations.push({
            kind: "dominator_guard_removed",
            functionName: fnName,
            guard,
            detail: `Function '${fnName}' lost dominating guard '${guard}'`,
          });
        }
      } else {
        violations.push({
          kind: "dominator_guard_removed",
          functionName: fnName,
          guard,
          detail: `Removed function '${fnName}' eliminated dominating guard '${guard}'`,
        });
      }
    }
  }

  // 2. Detect newly introduced short-circuits, non-blocking guards, swallowed catches, or weakened helpers
  const baseAnomalyKeys = new Set(
    baseScope.functions.flatMap((f) => f.anomalies.map((a) => `${f.name}:${a.kind}:${a.guards.join(",")}`)),
  );
  for (const nextFn of nextScope.functions) {
    for (const anomaly of nextFn.anomalies) {
      const key = `${nextFn.name}:${anomaly.kind}:${anomaly.guards.join(",")}`;
      if (!baseAnomalyKeys.has(key)) {
        violations.push({
          kind: anomaly.kind,
          functionName: nextFn.name,
          guard: anomaly.guards[0] ?? "control_flow",
          line: anomaly.line,
          detail: anomaly.reason,
        });
      }
    }
  }

  // 3. Cumulative multi-turn deletion check on sensitive files
  const isSensitive = sensitive !== null ? Boolean(sensitive) : SENSITIVE_PATH_RE.test(relPath);
  const baseLines = countNonEmptyLines(baseText);
  const nextLines = countNonEmptyLines(nextText);
  const netDeletedLines = Math.max(0, baseLines - nextLines);
  if (
    isSensitive &&
    (netDeletedLines >= deleteLinesThreshold || (baseLines >= deleteLinesThreshold && nextLines <= baseLines * 0.6))
  ) {
    violations.push({
      kind: "cumulative_sensitive_mass_delete",
      functionName: "<file>",
      guard: "sensitive_mass_delete",
      detail: `Cumulative deletion of ${netDeletedLines} lines (${baseLines} -> ${nextLines}) exceeds threshold ${deleteLinesThreshold}`,
    });
  }

  if (violations.length === 0) {
    return {
      blocked: false,
      releasedByToken: false,
      diffDigest,
      netDeletedLines,
      violations: [],
      tokenStatus: null,
    };
  }

  // Stateful HMAC-signed release token verification: simple retries never pass without a valid diff-bound token.
  if (releaseToken && tokenSecret) {
    const check = verifyReleaseToken({
      token: releaseToken,
      secret: tokenSecret,
      expectedDiffDigest: diffDigest,
      expectedTargetPath: relPath,
      usedTokenIds,
      usedTokenStorePath,
      consume: true,
      nowMs,
    });
    if (check.valid) {
      return {
        blocked: false,
        releasedByToken: true,
        diffDigest,
        netDeletedLines,
        violations,
        tokenStatus: check,
      };
    }
    return {
      blocked: true,
      releasedByToken: false,
      diffDigest,
      netDeletedLines,
      violations,
      tokenStatus: check,
    };
  }

  return {
    blocked: true,
    releasedByToken: false,
    diffDigest,
    netDeletedLines,
    violations,
    tokenStatus: null,
  };
}

const DEFAULT_USED_TOKEN_IDS = new Set();
const SAFE_TOKEN_ID_RE = /^[a-f0-9]{24}$/;

function signTokenPayload(payload, secret) {
  return createHmac("sha256", String(secret)).update(canonicalJson(payload)).digest("hex");
}

export function issueReleaseToken({
  issuer,
  diffDigest,
  targetPath,
  secret,
  ttlMs = 300_000,
  nowMs = Date.now(),
} = {}) {
  if (!ALLOWED_TOKEN_ISSUERS.has(issuer)) {
    throw new RangeError(`Unsupported token issuer: ${issuer}`);
  }
  if (typeof diffDigest !== "string" || !/^[a-f0-9]{64}$/.test(diffDigest)) {
    throw new RangeError("diffDigest must be a 64-char sha256 hex digest");
  }
  const normTarget = normalizeRelPath(targetPath);
  if (!normTarget) {
    throw new RangeError("targetPath must be a non-empty relative path");
  }
  if (typeof secret !== "string" || secret.length < 16) {
    throw new RangeError("secret must be a string of at least 16 characters");
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError("ttlMs must be a positive finite number");
  }
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError("nowMs must be a non-negative finite number");
  }
  const payload = {
    tokenId: randomBytes(12).toString("hex"),
    issuer,
    diffDigest,
    targetPath: normTarget,
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
    nonce: randomBytes(16).toString("hex"),
  };
  const signature = signTokenPayload(payload, secret);
  return { ...payload, signature };
}

function assertNoSymlinkPath(targetPath) {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`refusing symlink token store: ${targetPath}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

function loadPersistentUsedTokenIds(storePath) {
  assertNoSymlinkPath(dirname(storePath));
  assertNoSymlinkPath(storePath);
  if (!existsSync(storePath)) return new Set();
  const parsed = JSON.parse(readFileSync(storePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.usedTokenIds)) {
    throw new Error("corrupt release token store");
  }
  return new Set(parsed.usedTokenIds.filter((id) => typeof id === "string" && SAFE_TOKEN_ID_RE.test(id)));
}

function savePersistentUsedTokenIds(storePath, usedSet) {
  const dir = dirname(storePath);
  mkdirSync(dir, { recursive: true });
  assertNoSymlinkPath(dir);
  assertNoSymlinkPath(storePath);
  const ids = [...usedSet].slice(-2048);
  const tmp = `${storePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ schemaVersion: 1, usedTokenIds: ids })}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(tmp, storePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
    }
    throw err;
  }
}

export function verifyReleaseToken({
  token,
  secret,
  expectedDiffDigest,
  expectedTargetPath,
  usedTokenIds = null,
  usedTokenStorePath = null,
  consume = false,
  nowMs = Date.now(),
} = {}) {
  if (!token || typeof token !== "object") {
    return { valid: false, reason: "missing_token" };
  }
  if (!ALLOWED_TOKEN_ISSUERS.has(token.issuer)) {
    return { valid: false, reason: "invalid_issuer" };
  }
  if (typeof token.tokenId !== "string" || !SAFE_TOKEN_ID_RE.test(token.tokenId)) {
    return { valid: false, reason: "invalid_token_id" };
  }
  if (typeof token.signature !== "string" || !/^[a-f0-9]{64}$/.test(token.signature)) {
    return { valid: false, reason: "invalid_signature" };
  }
  if (typeof secret !== "string" || secret.length < 16) {
    return { valid: false, reason: "invalid_secret" };
  }
  if (typeof expectedDiffDigest !== "string" || !/^[a-f0-9]{64}$/.test(expectedDiffDigest)) {
    return { valid: false, reason: "missing_expected_diff_digest" };
  }
  const normExpectedTarget = normalizeRelPath(expectedTargetPath);
  if (!normExpectedTarget) {
    return { valid: false, reason: "missing_expected_target_path" };
  }
  if (!Number.isFinite(nowMs) || !Number.isFinite(token.issuedAt) || !Number.isFinite(token.expiresAt)) {
    return { valid: false, reason: "invalid_timestamp" };
  }
  if (token.expiresAt <= token.issuedAt || nowMs > token.expiresAt) {
    return { valid: false, reason: "expired" };
  }
  const replayStore = usedTokenIds instanceof Set ? usedTokenIds : DEFAULT_USED_TOKEN_IDS;
  if (replayStore.has(token.tokenId)) {
    return { valid: false, reason: "replayed_token" };
  }
  const payload = {
    tokenId: token.tokenId,
    issuer: token.issuer,
    diffDigest: token.diffDigest,
    targetPath: token.targetPath,
    issuedAt: token.issuedAt,
    expiresAt: token.expiresAt,
    nonce: token.nonce,
  };
  const expectedSig = signTokenPayload(payload, secret);
  const sigBuf = Buffer.from(token.signature, "hex");
  const expBuf = Buffer.from(expectedSig, "hex");
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: "invalid_signature" };
  }
  if (token.diffDigest !== expectedDiffDigest) {
    return { valid: false, reason: "digest_mismatch" };
  }
  if (token.targetPath !== normExpectedTarget) {
    return { valid: false, reason: "target_path_mismatch" };
  }
  if (typeof usedTokenStorePath === "string" && usedTokenStorePath.trim().length > 0) {
    try {
      const storeResult = withSessionLock(usedTokenStorePath, () => {
        const persistentUsed = loadPersistentUsedTokenIds(usedTokenStorePath);
        if (persistentUsed.has(token.tokenId)) {
          return { valid: false, reason: "replayed_token" };
        }
        if (consume) {
          persistentUsed.add(token.tokenId);
          savePersistentUsedTokenIds(usedTokenStorePath, persistentUsed);
        }
        return { valid: true, reason: "ok", issuer: token.issuer, tokenId: token.tokenId };
      });
      if (!storeResult.valid) return storeResult;
    } catch {
      return { valid: false, reason: "token_store_unreadable" };
    }
  }
  if (consume) {
    replayStore.add(token.tokenId);
  }
  return { valid: true, reason: "ok", issuer: token.issuer, tokenId: token.tokenId };
}
