const HANGUL_RE = /\p{Script=Hangul}/u;
const LATIN_RE = /\p{Script=Latin}/u;
const NON_LATIN_FOREIGN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Cyrillic}\p{Script=Arabic}]/u;
const FOREIGN_CLAUSE_RE =
  /\b(?:the|this|that|these|those|which|where|when|while|because|however|therefore|instead|should|would|could|must|cannot|doesn't|don't|won't|is|are|was|were|have|has|had|been|being|with|from|into|about|after|before|between|through|under|without|check|verify|update|change|remove|create|return|ensure|confirm|failed|passed|running|les|des|une|pour|avec|dans|der|die|das|und|nicht|mit|para|con|los|las|una)\b/gi;
const IMPERATIVE_UI_RE =
  /^(?:check|inspect|read|write|edit|update|fix|run|test|build|verify|create|delete|remove|refactor|analyze|search|review|install|deploy|merge|commit|implement|add|clean|sync|validate)\b/i;
const BOILERPLATE_THINKING_RE = /^(?:I(?:'m| am) thinking through how to approach this\.?\s*)/i;
const EXPLICIT_FOREIGN_POS_RE =
  /(?:영어(?:로)?\s*(?:답변|대답|작성|번역|써|말해|응답|설명|요약|출력)|영문(?:으로)?\s*(?:작성|번역|답변|써|출력)|translate\s+(?:this|it|the\s+\w+)?\s*(?:to|into)\s+(?:english|japanese|chinese|french|german|spanish)|(?:reply|respond|answer|write|explain|output)\s+in\s+(?:english|japanese|chinese|french|german|spanish))/i;
const EXPLICIT_FOREIGN_NEG_RE =
  /(?:영어(?:로)?\s*(?:답변|대답|작성|쓰|말하|출력)?\s*(?:하지\s*마|말고|금지|안\s*돼)|(?:don't|do not|never)\s+(?:reply|respond|write|answer)\s+in\s+english|왜\s*(?:자꾸\s*)?영어|kept\s+replying\s+in\s+english|영어(?:로)?\s*된\s*(?:에러|로그|문서|오류))/i;
const EXPLICIT_KOREAN_OVERRIDE_RE = /한국어(?:로)?\s*(?:답변|대답|작성|설명|응답|말해|써)/i;
export function stripNonProse(raw, { field = "content" } = {}) {
  if (typeof raw !== "string" || !raw) return "";
  let text = field === "thinking" ? raw.replace(BOILERPLATE_THINKING_RE, "") : raw;
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ");
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ");
  const lines = text.split(/\r?\n/);
  const kept = [];
  let fence = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const m = /^(`{3,}|~{3,})/.exec(trimmed);
    if (m) {
      if (!fence) fence = m[1][0];
      else if (trimmed.startsWith(fence.repeat(3))) fence = null;
      continue;
    }
    if (fence || trimmed.startsWith(">")) continue;
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/`[^`\n]{1,300}`/g, " ")
    .replace(/\[[^\]]+\]\([^)]+\)/g, " ")
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .replace(/(?:^|\s)(?:\/[\w.-]+){2,}/g, " ")
    .replace(/\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z0-9_./-]+\b/g, " ")
    .replace(/\b[a-z]+(?:_[a-z0-9]+)+\b/g, " ")
    .replace(/\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, " ")
    .replace(/(?:^|\s)--?[a-z0-9][a-z0-9-]*/gi, " ")
    .replace(/\b[A-Z0-9]{2,8}(?:\s+[A-Z0-9]{2,8}){0,2}\b/g, " ");
}
export function measureUnicodeScripts(text) {
  let hangul = 0;
  let latin = 0;
  let nonLatinForeign = 0;
  for (const ch of String(text ?? "")) {
    if (HANGUL_RE.test(ch)) hangul += 1;
    else if (LATIN_RE.test(ch)) latin += 1;
    else if (NON_LATIN_FOREIGN_RE.test(ch)) nonLatinForeign += 1;
  }
  const foreign = latin + nonLatinForeign;
  const natural = hangul + foreign;
  return {
    hangul,
    latin,
    nonLatinForeign,
    foreign,
    natural,
    hangulRatio: natural > 0 ? hangul / natural : 1,
  };
}
export function isExplicitForeignRequest(prompt) {
  if (typeof prompt !== "string" || !prompt.trim()) return false;
  const cleaned = stripNonProse(prompt, { field: "content" });
  if (!EXPLICIT_FOREIGN_POS_RE.test(cleaned)) return false;
  if (EXPLICIT_FOREIGN_NEG_RE.test(cleaned)) return false;
  if (EXPLICIT_KOREAN_OVERRIDE_RE.test(cleaned)) return false;
  return true;
}
export function analyzeField(field, text, { allowForeignContent = false } = {}) {
  if (field === "content" && allowForeignContent) {
    return { status: "korean", purity: 1, reason: "foreign_allowed" };
  }
  const cleaned = stripNonProse(text, { field });
  const m = measureUnicodeScripts(cleaned);
  if (m.nonLatinForeign >= 4 && (m.hangul === 0 || m.nonLatinForeign / Math.max(1, m.natural) >= 0.25)) {
    return { status: "drifted", purity: Number(m.hangulRatio.toFixed(4)), reason: "non_latin_script_drift" };
  }
  if (m.natural < 16) {
    const words = (cleaned.match(/[A-Za-z]{2,}/g) ?? []).length;
    if (words >= 4 && m.latin >= 16 && m.hangul <= 2) {
      return { status: "drifted", purity: Number(m.hangulRatio.toFixed(4)), reason: "short_foreign_prose" };
    }
    return { status: "korean", purity: Number(m.hangulRatio.toFixed(4)), reason: "insufficient" };
  }
  if (m.latin >= 16 && m.hangulRatio < 0.45) {
    return { status: "drifted", purity: Number(m.hangulRatio.toFixed(4)), reason: "low_hangul_purity" };
  }
  for (const para of cleaned.split(/\n{2,}/)) {
    const pm = measureUnicodeScripts(para);
    if (pm.natural >= 32 && pm.latin >= 24 && pm.hangulRatio <= 0.25) {
      return { status: "drifted", purity: Number(pm.hangulRatio.toFixed(4)), reason: "foreign_paragraph" };
    }
    const clauseHits = (para.match(FOREIGN_CLAUSE_RE) ?? []).length;
    if (pm.latin >= 24 && clauseHits >= 3 && pm.hangulRatio < 0.78) {
      return { status: "drifted", purity: Number(pm.hangulRatio.toFixed(4)), reason: "embedded_foreign_clause" };
    }
  }
  return { status: "korean", purity: Number(m.hangulRatio.toFixed(4)), reason: "ok" };
}
export function analyzeUiLabel(raw) {
  if (typeof raw !== "string" || !raw.trim()) return { status: "korean", reason: "empty" };
  const text = raw.trim();
  const m = measureUnicodeScripts(text);
  if (m.nonLatinForeign >= 2 && m.hangul === 0) return { status: "drifted", reason: "non_latin_ui" };
  if (m.hangul >= 2 && m.hangulRatio >= 0.45) return { status: "korean", reason: "ok" };
  const words = text.match(/[A-Za-z][A-Za-z0-9'-]*/g) ?? [];
  if (words.length === 0) return { status: "korean", reason: "symbols" };
  if (IMPERATIVE_UI_RE.test(text) && words.length >= 2) return { status: "drifted", reason: "imperative_english_ui" };
  const lowerWords = words.filter((w) => /^[a-z]{2,}$/.test(w)).length;
  if (lowerWords >= 2 && m.hangul < 2) return { status: "drifted", reason: "english_ui_phrase" };
  if (words.length > 4 && m.hangul < 2) return { status: "drifted", reason: "long_english_ui" };
  return { status: "korean", reason: "proper_noun" };
}
export function extractUiLabels(toolName, args = {}) {
  const out = [];
  const push = (v) => { if (typeof v === "string" && v.trim()) out.push(v.trim()); };
  if (toolName === "update_steps" || toolName === "update_plan") {
    for (const s of Array.isArray(args.steps ?? args.plan) ? (args.steps ?? args.plan) : []) push(s?.title ?? s?.step);
  } else if (toolName === "todo_write") {
    for (const t of Array.isArray(args.todos) ? args.todos : []) push(t?.content ?? t?.title ?? t?.subject);
  } else if (toolName === "task_create" || toolName === "task_update") {
    push(args.subject ?? args.title);
  } else if (toolName === "ask_question") {
    for (const q of Array.isArray(args.questions) ? args.questions : []) {
      push(q?.question);
      for (const opt of Array.isArray(q?.options) ? q.options : []) {
        push(typeof opt === "string" ? opt : opt?.label);
      }
    }
  }
  return out;
}
// --- Language Canary State Machine ---
export function createCanaryState() {
  return { status: "clean", firstApplicableSeen: false, consecutiveDrifts: 0, consecutiveNormal: 0, cooldownRemaining: 0 };
}
export function transitionCanary(prev, { applicable, drift }, { kWarn = 2, kReset = 3, recoverCleanTurns = 2, cooldownTurns = 3 } = {}) {
  const s = { ...createCanaryState(), ...(prev ?? {}) };
  if (!applicable) return { state: s, event: "not_applicable" };
  if (!s.firstApplicableSeen) {
    s.firstApplicableSeen = true;
    if (drift) return { state: s, event: "load_failure" };
    s.consecutiveNormal = 1;
    return { state: s, event: "normal" };
  }
  if (!drift) {
    s.consecutiveDrifts = 0;
    s.consecutiveNormal += 1;
    if (s.cooldownRemaining > 0) s.cooldownRemaining -= 1;
    if (s.status !== "clean" && s.consecutiveNormal >= recoverCleanTurns) {
      s.status = "clean";
      return { state: s, event: "recovered" };
    }
    return { state: s, event: "normal" };
  }
  s.consecutiveNormal = 0;
  s.consecutiveDrifts += 1;
  if (s.consecutiveDrifts >= kReset) {
    if (s.cooldownRemaining > 0) {
      s.cooldownRemaining -= 1;
      return { state: s, event: "handoff_suppressed" };
    }
    s.status = "handoff_required";
    s.cooldownRemaining = cooldownTurns;
    return { state: s, event: "handoff_required" };
  }
  if (s.consecutiveDrifts >= kWarn) {
    s.status = "suspect";
    return { state: s, event: "suspect" };
  }
  return { state: s, event: "drift" };
}
