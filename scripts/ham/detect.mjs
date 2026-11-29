import { stripInlineCode } from "../analyzer/stripper.mjs";
import { isHostGeneratedPrompt } from "../host/claude-transcript.mjs";

// Same limit as the Claude transcript reader: past it the role marker cannot be checked either.
const MAX_PROMPT_CHARS = 16_384;
const EXPLICIT = /^\s*\/(?:hstack:)?ham-mode(?=$|\s)/i;
const OTHER_SLASH = /^\s*\/[A-Za-z]/;
const SPAM = /(?:^|[^A-Za-z])spam|스팸/i;
const HANGUL = /[가-힣]/;
// A whole whitespace word: opening brackets, the token, a manner particle, one colon, closing punctuation.
const WORD = /^([(\[{]*)(?:(ham)|(햄모드))(모드로|모드|으로|로)?(:?)([.,!?;)\]}…]*)$/iu;
const MODE_NEXT = /^(?:mode[.,!?;:)\]}…]*$|모드)/i;
// Any word starting with 안 negates: fused 안 (안감, 안주) cannot be told from a noun by spelling, so it errs toward off.
const NEG_AFTER_PREFIX = /^(?:안|말고|빼고|없이|금지|쓰지|하지|끄고|끄기|끄지|꺼|해제|그만|대신|아니)/;
const NEG_AFTER_EXACT = new Set(["off"]);
const NEG_BEFORE = new Set(["no", "not", "without", "don't", "dont", "never", "off", "disable", "stop"]);
const LEAD_BEFORE = new Set(["use", "using", "enable", "activate"]);
const FENCE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
const QUOTES = new Map([['"', '"'], ["'", "'"], ["“", "”"], ["‘", "’"]]);

const stripTrailing = (word) => word.replace(/[.,!?;:)\]}…]+$/, "").toLowerCase();
// `모드말고` carries its negation inside the mode word.
const negatesAfter = (word) => {
  const rest = word.replace(/^(?:모드로|모드)/, "");
  return NEG_AFTER_PREFIX.test(rest) || NEG_AFTER_EXACT.has(stripTrailing(rest));
};
// NFKC leaves the typographic apostrophe of `don’t` alone.
const lowerWord = (word) => (word ?? "").toLowerCase().replace(/[’‘]/g, "'");

// An unclosed fence hides everything after it.
function linesOutsideFences(text) {
  const out = [];
  let fence = null;
  for (const line of text.split("\n")) {
    const match = FENCE.exec(line);
    if (fence === null) {
      if (match) fence = match[1];
      else out.push(line);
    } else if (match && match[1][0] === fence[0] && match[1].length >= fence.length && match[2].trim() === "") {
      fence = null;
    }
  }
  return out;
}

// An unpaired quote stays, so the word that holds it fails WORD.
function dropQuotedSpans(line) {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const close = QUOTES.get(line[i]);
    // An apostrophe after a Latin letter is a contraction, not a quote.
    if (close === undefined || (line[i] === "'" && i > 0 && /[A-Za-z]/.test(line[i - 1]))) {
      out += line[i];
      continue;
    }
    const end = line.indexOf(close, i + 1);
    if (end === -1) {
      out += line.slice(i);
      break;
    }
    out += " ";
    i = end;
  }
  return out;
}

function judgeWords(words, hasHangul) {
  let verdict = null;
  for (let i = 0; i < words.length; i++) {
    let match = WORD.exec(words[i]);
    let next = words[i + 1] ?? "";
    let last = i === words.length - 1;
    let modeWord = "";
    if (!match && words[i] === "햄" && next.startsWith("모드")) {
      match = ["", "", undefined, "햄모드", "모드", "", ""];
      modeWord = next;
      next = words[i + 2] ?? "";
      last = i + 1 === words.length - 1;
    }
    if (!match) continue;
    const prev = lowerWord(words[i - 1]);
    const prev2 = lowerWord(words[i - 2]);
    const withMode = MODE_NEXT.test(next);
    const after = withMode ? words[i + 2] ?? "" : next;
    const negated = [modeWord, next, after].some((word) => word && negatesAfter(word)) ||
      NEG_BEFORE.has(prev) || (LEAD_BEFORE.has(prev) && NEG_BEFORE.has(prev2));
    if (negated) {
      verdict = { mode: "none", why: "negated" };
    } else if (match[3] || match[4]) {
      verdict = { mode: "natural", why: "josa" };
    } else if (withMode) {
      verdict = { mode: "natural", why: "mode" };
    } else {
      const opens = i === 0 && (match[5] === ":" || match[6].startsWith(",") || match[1].length > 0);
      if (words.length === 1 || opens || (last && hasHangul) || LEAD_BEFORE.has(prev)) {
        verdict = { mode: "natural", why: "bare" };
      }
    }
  }
  return verdict ?? { mode: "none", why: "no-token" };
}

export function detectHamTrigger(promptText) {
  if (typeof promptText !== "string" || promptText.length === 0) return { mode: "none", why: "empty" };
  if (promptText.length > MAX_PROMPT_CHARS) return { mode: "none", why: "oversize" };
  if (isHostGeneratedPrompt(promptText)) return { mode: "none", why: "host" };
  const text = promptText.normalize("NFKC").replace(/\r\n?/g, "\n");
  if (EXPLICIT.test(text)) return { mode: "explicit", why: "slash" };
  if (OTHER_SLASH.test(text)) return { mode: "none", why: "other-slash" };
  const kept = linesOutsideFences(text).filter((line) => !/^[ \t]*>/.test(line)).join("\n");
  const body = stripInlineCode(kept).split("\n").map(dropQuotedSpans).join("\n");
  if (SPAM.test(body)) return { mode: "none", why: "spam-context" };
  return judgeWords(body.split(/\s+/).filter(Boolean), HANGUL.test(body));
}
