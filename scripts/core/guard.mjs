// 계층 1 공유 코어: 한국어 모국어 비중 및 UI 라벨 검사
const HANGUL_RE = /\p{Script=Hangul}/u;
const LATIN_RE = /\p{Script=Latin}/u;
const NON_LATIN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Cyrillic}\p{Script=Arabic}]/u;
const FOREIGN_CLAUSE_RE = /\b(?:the|this|that|which|where|when|while|because|however|therefore|instead|should|would|could|must|cannot|is|are|was|were|have|has|had|with|from|into|about|after|before|without|check|verify|update|change|remove|create|return|ensure|confirm|failed|passed|running)\b/gi;
const IMPERATIVE_UI_RE = /^(?:check|inspect|read|write|edit|update|fix|run|test|build|verify|create|delete|remove|refactor|analyze|search|review|install|deploy|merge|commit|implement|add|clean|sync|validate)\b/i;
const FOREIGN_POS_RE = /(?:영어(?:로)?\s*(?:답변|대답|작성|번역|써|말해|응답|설명|요약|출력)|영문(?:으로)?\s*(?:작성|번역|답변|써|출력)|(?:translate|reply|respond|answer|write|explain|output)\s+(?:this\s+)?(?:to|into|in)\s+(?:english|japanese|chinese|french|german|spanish))/i;
const FOREIGN_NEG_RE = /(?:영어(?:로)?\s*(?:답변|대답|작성|쓰|말하|출력)?\s*(?:하지\s*마|말고|금지|안\s*돼)|(?:don't|do not|never)\s+(?:reply|respond|write|answer)\s+in\s+english|영어(?:로)?\s*(?:된|출력(?:되는|된)|표시(?:되는|된)|작성(?:되는|된))\s*(?:에러|로그|문서|오류|버그|메시지)|['"][^'"]*(?:reply|respond|answer|write)\s+in\s+english[^'"]*['"]|한국어(?:로)?\s*(?:답변|대답|작성|설명|응답|말해|써))/i;
const TITLE_CASE_UI_RE = /^(?:auth|token|validation|check|status|test|tests|code|file|files|config|setup|server|client|update|review|audit|branch|commit|build|deploy|error|bug|fix|plan|step|task|mode|gate|hook|system|module|run|verify|inspect|read|write|edit|create|delete|remove|sync|validate)$/i;

export function stripNonProse(raw, { field = "content" } = {}) {
  if (typeof raw !== "string" || !raw) return "";
  let text = field === "thinking" ? raw.replace(/^(?:I(?:'m| am) thinking through how to approach this\.?\s*)/i, "") : raw;
  text = text.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/gi, " ");
  const kept = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(t)) { inFence = !inFence; continue; }
    if (!inFence && t && !t.startsWith(">")) kept.push(line);
  }
  let out = kept.join("\n")
    .replace(/`[^`\n]{1,300}`|\[[^\]]+\]\([^)]+\)|\bhttps?:\/\/\S+|(?:^|\s)(?:\/[\w.-]+){2,}|\b[A-Za-z_]\w*\.[A-Za-z0-9_./-]+\b|\b[a-z]+(?:_[a-z0-9]+)+\b|(?:^|\s)--?[a-z0-9-]+/gi, " ")
    .replace(/\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, " ")
    .replace(/\bv?\d+(?:\.\d+)+(?:-[A-Za-z0-9.-]+)?\b|\b0[xob][0-9a-f]+\b|\b\d+(?:\.\d+)?(?:ms|ns|us|s|m|h|d|kb|mb|gb|tb|k|b|px|rem|em|vh|vw|fps|hz)\b/gi, " ")
    .replace(/\b[A-Z][A-Z0-9_]{1,24}\b/g, " ")
    .replace(/\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b/g, " ")
    .replace(/\b[a-z0-9]+(?:-[a-z0-9.]+){2,}\b|\b[a-z]+-[a-z0-9.-]*\d[a-z0-9.-]*\b/gi, " ");
  if (field === "thinking") {
    out = out.replace(/\b[A-Za-z][A-Za-z0-9_.-]{1,30}(?=(?:은|는|이|가|을|를|의|에|에서|로|으로|와|과|도|만|부터|까지)(?:\s|[.,!?]|$))/g, " ");
  }
  return out;
}
export function measureUnicodeScripts(text) {
  let hangul = 0, latin = 0, nonLatinForeign = 0;
  for (const ch of String(text ?? "")) {
    if (HANGUL_RE.test(ch)) hangul++;
    else if (LATIN_RE.test(ch)) latin++;
    else if (NON_LATIN_RE.test(ch)) nonLatinForeign++;
  }
  const foreign = latin + nonLatinForeign, natural = hangul + foreign;
  return { hangul, latin, nonLatinForeign, foreign, natural, hangulRatio: natural > 0 ? hangul / natural : 1 };
}
export function isExplicitForeignRequest(prompt) {
  if (typeof prompt !== "string" || !prompt.trim()) return false;
  const cleaned = stripNonProse(prompt);
  return FOREIGN_POS_RE.test(cleaned) && !FOREIGN_NEG_RE.test(cleaned);
}
export function analyzeField(field, text, { allowForeignContent = false } = {}) {
  if (field === "content" && allowForeignContent) return { status: "korean", purity: 1, reason: "foreign_allowed" };
  const cleaned = stripNonProse(text, { field }), m = measureUnicodeScripts(cleaned);
  const purity = Number(m.hangulRatio.toFixed(4));
  if (m.nonLatinForeign >= 4 && (m.hangul === 0 || m.nonLatinForeign / Math.max(1, m.natural) >= 0.25)) return { status: "drifted", purity, reason: "non_latin_script_drift" };
  if (m.natural < 16) return ((cleaned.match(/[A-Za-z]{2,}/g) ?? []).length >= 4 && m.latin >= 16 && m.hangul <= 2) ? { status: "drifted", purity, reason: "short_foreign_prose" } : { status: "korean", purity, reason: "insufficient" };
  if (m.latin >= 16 && m.hangulRatio < 0.45) return { status: "drifted", purity, reason: "low_hangul_purity" };
  for (const para of cleaned.split(/\n{2,}/)) {
    const pm = measureUnicodeScripts(para);
    if (pm.natural >= 32 && pm.latin >= 24 && pm.hangulRatio <= 0.25) return { status: "drifted", purity: Number(pm.hangulRatio.toFixed(4)), reason: "foreign_paragraph" };
    if (pm.latin >= 24 && (para.match(FOREIGN_CLAUSE_RE) ?? []).length >= 3 && pm.hangulRatio < 0.78) return { status: "drifted", purity: Number(pm.hangulRatio.toFixed(4)), reason: "embedded_foreign_clause" };
  }
  return { status: "korean", purity, reason: "ok" };
}
export function analyzeUiLabel(raw) {
  if (typeof raw !== "string" || !raw.trim()) return { status: "korean", reason: "empty" };
  const text = raw.trim(), m = measureUnicodeScripts(text);
  if (m.nonLatinForeign >= 2 && m.hangul === 0) return { status: "drifted", reason: "non_latin_ui" };
  if (m.hangul >= 2 && m.hangulRatio >= 0.45) return { status: "korean", reason: "ok" };
  const words = text.match(/[A-Za-z][A-Za-z0-9'-]*/g) ?? [];
  if (words.length === 0) return { status: "korean", reason: "symbols" };
  if (IMPERATIVE_UI_RE.test(text) && words.length >= 2) return { status: "drifted", reason: "imperative_english_ui" };
  if (words.filter((w) => /^[a-z]{2,}$/.test(w)).length >= 2 && m.hangul < 2) return { status: "drifted", reason: "english_ui_phrase" };
  if (words.length > 4 && (m.hangul < 2 || m.hangulRatio < 0.25)) return { status: "drifted", reason: "long_english_ui" };
  if (words.length >= 3 && m.hangul < 2 && words.filter((w) => TITLE_CASE_UI_RE.test(w)).length >= 2) return { status: "drifted", reason: "english_ui_phrase" };
  return { status: "korean", reason: "proper_noun" };
}
const UI_ALIASES = Object.freeze({ TodoWrite: "update_steps", TaskCreate: "task_create", TaskUpdate: "task_update", AskUserQuestion: "ask_question" });
export function extractUiLabels(toolName, args = {}) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const norm = UI_ALIASES[toolName] ?? toolName, out = [];
  const push = (v) => { if (typeof v === "string" && v.trim()) out.push(v.trim()); };
  if (norm === "update_steps" || norm === "update_plan" || norm === "todo_write") {
    for (const s of Array.isArray(a.steps ?? a.plan) ? (a.steps ?? a.plan) : []) push(s?.title ?? s?.step);
    for (const t of Array.isArray(a.todos) ? a.todos : []) push(t?.content ?? t?.title ?? t?.subject);
  } else if (norm === "task_create" || norm === "task_update") push(a.subject ?? a.title);
  else if (norm === "ask_question") {
    for (const q of Array.isArray(a.questions) ? a.questions : []) {
      push(q?.header); push(q?.question);
      for (const o of Array.isArray(q?.options) ? q.options : []) push(typeof o === "string" ? o : o?.label);
    }
  }
  return out;
}

// 인간 전문가 한국어 문체 감지기 (AI Slop + im-not-ai 3단계 심각도 S1/S2/S3 통합)
const MAX_PROSE_SCAN_CHARS = 65_536;
const INVISIBLE_ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const SPECIAL_SPACE_RE = /[\u00A0\u202F]/g;
const TECH_REQ_RE = /(?:코드(?:를|도)?\s*(?:보여|알려|작성|출력|적어|제공|짜|설명)|명령어(?:를|도)?\s*(?:보여|알려|출력|적어|제공|실행)|터미널\s*명령어|개발자\s*용어(?:로)?|기술적(?:으로)?\s*(?:설명|알려|상세)|정규식(?:을)?\s*(?:보여|알려)|함수\s*이름|변수\s*이름|에러\s*(?:원문|로그\s*원문)|(?:show|give|print|output|write)\s+(?:me\s+)?(?:the\s+)?(?:code|command|commands|snippet|regex|stack\s*trace))/i;
const STRICT_PROSE_REQ_RE = /(?:AI\s*(?:티|냄새|문체|슬롭|slop)\s*(?:없이|없애|제거|지워)|(?:사람|인간)(?:이|처럼)\s*(?:쓴\s*것처럼|자연스럽게)\s*(?:다듬|고쳐|써|윤문|작성)|완전\s*사람처럼|엄격(?:하게)?\s*(?:윤문|교정|문체)|\[hstack:strict-prose\])/i;
const SYCOPHANTIC_OPEN_RE = /^(?:좋은\s*질문입니다|아주\s*좋은\s*(?:질문|지적|의견)입니다|핵심을\s*정확히\s*짚으셨습니다|정확히\s*핵심을\s*짚으셨습니다|네,\s*기꺼이\s*도와드리겠습니다|물론이죠[!.]?\s*(?:바로|기꺼이)|탁월한\s*(?:선택|질문|지적)입니다|정말\s*훌륭한\s*질문입니다)/;
const CALLCENTER_CLOSE_RE = /(?:도움이\s*되셨기를\s*바랍니다|추가로\s*궁금하신\s*점이\s*(?:있으시면|있다면)\s*언제든|더\s*(?:궁금하신|필요한)\s*(?:점|것)이\s*있(?:으시면|다면)\s*언제든|언제든(?:지)?\s*편하게\s*(?:말씀해|질문해)\s*주세요|언제든\s*말씀해\s*주세요)[.!~\s]*$/;
const NEG_CONTRAST_RE = /(?:단순히\s+[^\n.!?]{1,40}(?:이|가)\s*아니라|그저\s+[^\n.!?]{1,35}에\s*그치지\s*않고|단순한\s+[^\n.!?]{1,30}(?:을|를)\s*넘어)/;
const HARD_JARGON_RE = /(?:\bSHA-?256\b|\bTOCTOU\b|\bJSON-RPC\b|\bstdio\b|\bRed-Green\b|\bexit\s+code\b|뮤텍스|심링크|직렬화|역직렬화|회귀\s*테스트|퍼저|퍼징|불변식|멱등성|서킷브레이커|워크트리|종료\s*코드|페이로드|스키마)/i;
const INLINE_CMD_RE = /`(?:git\s+(?:add|commit|push|status|diff|checkout|reset)|node\s+(?:--test|test\/|scripts\/)|npm\s+(?:run|test|install)|bash\s+|curl\s+)[^`\n]{0,120}`/i;
const BOLD_COLON_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+\*\*[^*\n]{1,40}:\*\*/;
const STOCK_FORMULA_RE = /(?:시사하는\s*바가\s*큽니다|매우\s*중요한\s*의미를\s*지닙니다|주목할\s*필요가\s*있습니다|결론적으로\s*말씀드리면|요약하자면\s*다음과\s*같습니다)/;
const SEVERE_TRANSLATIONESE_RE = /(?:되어지다|되어집니다|되어진\b|에\s*있어서(?:의)?|에\s*의해(?:서)?\s*(?:생성|처리|결정|수행|작성|발생)|라는\s*사실은\s+[^\n.!?]{1,30}(?:을|를)\s*시사)/;
const LEXICAL_CALQUE_RE = /(?:렌즈로\s*(?:보면|바라보면|살펴보면)|(?:두|세|네)\s*개의\s*축으로|패러다임의\s*전환|유기적으로\s*(?:결합|연결)|다각도로\s*조명|지형도를\s*바꾸|촉매제\s*역할|새로운\s*지평을)/;
const DECORATIVE_EMOJI_RE = /[✅🚀💡✨🔥📌🎯⚡🎉👉📢🛠️🔍📊]/gu;
const LINE_CONNECTOR_RE = /(?:^|[.!?]\s+)(?:게다가|따라서|반면에|뿐만\s*아니라|더\s*나아가|아울러),/gm;
const PAREN_EN_RE = /[가-힣]\([A-Za-z][A-Za-z0-9 _-]{1,30}\)/g;
const CURLY_QUOTE_RE = /[“”‘’]/g;

export function sanitizeInvisibleChars(raw) {
  if (typeof raw !== "string" || !raw) return "";
  return raw.replace(INVISIBLE_ZERO_WIDTH_RE, "").replace(SPECIAL_SPACE_RE, " ");
}
export function isExplicitTechnicalRequest(prompt) {
  return typeof prompt === "string" && prompt.trim().length > 0 && TECH_REQ_RE.test(prompt);
}
export function isExplicitStrictProseRequest(prompt) {
  return typeof prompt === "string" && prompt.trim().length > 0 && STRICT_PROSE_REQ_RE.test(prompt);
}
export function resolveEffectiveProseMode(cfg = {}, prompt = "", env = process.env) {
  const envMode = typeof env?.HSTACK_PROSE_MODE === "string" ? env.HSTACK_PROSE_MODE.trim().toLowerCase() : "";
  if (envMode === "advisory" || envMode === "strict" || envMode === "off") return envMode;
  const base = ["advisory", "strict", "off"].includes(cfg?.proseMode) ? cfg.proseMode : "advisory";
  if (base === "off") return "off";
  if (isExplicitStrictProseRequest(prompt)) return "strict";
  return base;
}
function extractProseRegions(text) {
  const proseLines = [];
  let inFence = false, codeBlockCount = 0;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(t)) {
      if (!inFence) { inFence = true; codeBlockCount++; } else inFence = false;
      continue;
    }
    if (inFence || !t || t.startsWith(">") || /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(t)) continue;
    proseLines.push(line);
  }
  return { proseText: proseLines.join("\n"), proseLines, codeBlockCount };
}
export function analyzeHumanProse(rawText, { prompt = "", allowTechnical = false } = {}) {
  const empty = { status: "clean", severity: "none", score: 0, findings: [], summary: "" };
  if (typeof rawText !== "string" || !rawText.trim()) return empty;
  if (isExplicitForeignRequest(prompt)) return empty;
  const clipped = rawText.length > MAX_PROSE_SCAN_CHARS ? rawText.slice(0, MAX_PROSE_SCAN_CHARS) : rawText;
  const hadInvisible = INVISIBLE_ZERO_WIDTH_RE.test(clipped) || SPECIAL_SPACE_RE.test(clipped);
  INVISIBLE_ZERO_WIDTH_RE.lastIndex = 0;
  SPECIAL_SPACE_RE.lastIndex = 0;
  const cleanedRaw = sanitizeInvisibleChars(clipped);
  const techAllowed = Boolean(allowTechnical || isExplicitTechnicalRequest(prompt));
  const { proseText, proseLines, codeBlockCount } = extractProseRegions(cleanedRaw);
  const proseNoLinks = proseText.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\bhttps?:\/\/\S+/gi, "");
  const proseNoCode = proseNoLinks.replace(/`[^`\n]{1,200}`/g, " ");
  const findings = [];
  const add = (id, severity, weight, label, sample = "") => findings.push({ id, severity, weight, label, sample: String(sample).trim().slice(0, 40) });

  // S1 결정적 기계 지문 (+3)
  const firstLine = proseLines[0]?.trim() ?? "";
  const lastLine = proseLines[proseLines.length - 1]?.trim() ?? "";
  const openM = SYCOPHANTIC_OPEN_RE.exec(firstLine);
  if (openM) add("sycophantic_opening", "S1", 3, "첫 문장 접대성 맞장구", openM[0]);
  const closeM = CALLCENTER_CLOSE_RE.exec(lastLine);
  if (closeM) add("callcenter_closing", "S1", 3, "끝 문장 고객센터 인사말", closeM[0]);
  if (proseNoCode.includes("\u2014")) add("em_dash_or_semicolon", "S1", 3, "긴 줄표(—) 사용", "—");
  else if (/(?:^|[^&A-Za-z0-9#]);(?:\s|$)/.test(proseNoCode)) add("em_dash_or_semicolon", "S1", 3, "산문 세미콜론(;) 사용", ";");
  const negM = NEG_CONTRAST_RE.exec(proseNoCode);
  if (negM) add("negative_contrast_frame", "S1", 3, "부정 대조 상투 구문", negM[0]);
  if (!techAllowed) {
    if (codeBlockCount > 0) add("unrequested_code_block", "S1", 3, "요청 없는 코드 블록 노출", "```");
    const jargonM = HARD_JARGON_RE.exec(proseNoCode);
    if (jargonM) add("unrequested_jargon", "S1", 3, "요청 없는 개발자 전문 용어 노출", jargonM[0]);
    const cmdM = INLINE_CMD_RE.exec(proseNoLinks);
    if (cmdM) add("unrequested_command", "S1", 3, "요청 없는 터미널 명령어 노출", cmdM[0]);
  }

  // S2 강한 지문 (+2)
  const boldColonCount = proseLines.filter((l) => BOLD_COLON_LINE_RE.test(l)).length;
  if (boldColonCount >= 3) add("bold_colon_list_spam", "S2", 2, "굵은 라벨 목록 도배", `${boldColonCount}줄`);
  if (proseNoCode.includes("첫째,") && proseNoCode.includes("둘째,") && proseNoCode.includes("셋째,")) {
    add("mechanical_triad_enum", "S2", 2, "기계적 삼단 나열(첫째·둘째·셋째)", "첫째, 둘째, 셋째");
  }
  const stockM = STOCK_FORMULA_RE.exec(proseNoCode);
  if (stockM) add("stock_closing_formula", "S2", 2, "공허한 결산 상투어", stockM[0]);
  const transM = SEVERE_TRANSLATIONESE_RE.exec(proseNoCode);
  if (transM) add("severe_translationese", "S2", 2, "부자연스러운 번역투·이중피동", transM[0]);
  const calqueM = LEXICAL_CALQUE_RE.exec(proseNoCode);
  if (calqueM) add("lexical_calque", "S2", 2, "영어 직역 은유 어휘", calqueM[0]);
  const arrowCount = (proseNoCode.match(/→/g) ?? []).length;
  const emojiCount = (proseNoCode.match(DECORATIVE_EMOJI_RE) ?? []).length;
  if (arrowCount >= 2 || emojiCount >= 2) add("prose_arrow_or_emoji_spam", "S2", 2, "화살표·장식 이모지 남발", arrowCount >= 2 ? `→ ${arrowCount}회` : `이모지 ${emojiCount}회`);

  // S3 약한 보조 지문 (+1)
  const connCount = (proseNoCode.match(LINE_CONNECTOR_RE) ?? []).length;
  if (connCount >= 3) add("connector_overuse", "S3", 1, "문두 접속사 남발", `${connCount}회`);
  const parenEnCount = (proseNoCode.match(PAREN_EN_RE) ?? []).length;
  if (parenEnCount >= 3) add("paren_english_overuse", "S3", 1, "괄호 영어 병기 과다", `${parenEnCount}회`);
  const curlyCount = (proseNoCode.match(CURLY_QUOTE_RE) ?? []).length;
  if (hadInvisible || curlyCount >= 4) add("invisible_or_curly_chars", "S3", 1, "투명 특수문자·둥근 따옴표 혼입", hadInvisible ? "투명 문자" : `둥근 따옴표 ${curlyCount}개`);
  const sentences = proseNoCode.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length >= 12);
  if (sentences.length >= 5) {
    let run = 0, maxRun = 0;
    for (const s of sentences) { if (/입니다\.$/.test(s)) { run++; if (run > maxRun) maxRun = run; } else run = 0; }
    if (maxRun >= 5) add("rhythm_monotony", "S3", 1, "단조로운 어미·호흡 반복", `${maxRun}문장 연속`);
  }

  const score = findings.reduce((sum, f) => sum + f.weight, 0);
  const hasS1 = findings.some((f) => f.severity === "S1");
  const status = (hasS1 || score >= 3) ? "slop_detected" : "clean";
  const severity = hasS1 ? "S1" : (score >= 3 ? "S2" : (score > 0 ? "S3" : "none"));
  const summary = findings.slice(0, 4).map((f) => (f.sample ? `${f.label}("${f.sample}")` : f.label)).join(", ");
  return { status, severity, score, findings, summary };
}
export function formatProseFeedback(result, { blocking = false } = {}) {
  const details = result?.summary || "기계적 문체 패턴";
  if (blocking) {
    return `[인간 문체 점검] 방금 초안에서 기계적인 표현이 감지되었습니다(${details}). 사실·수치·원래 말투는 그대로 유지하고 전체 글을 갈아엎지 말되, 지적된 구간만 마침표와 쉼표 중심의 자연스러운 일상 한국어 평서문으로 딱 한 차례 다듬어 다시 답하세요.`;
  }
  return `[인간 문체 점검] 방금 응답에서 기계적인 표현이 감지되었습니다(${details}). 다음 답변부터는 사실·수치·말투를 유지하면서 지적된 표현 없이 단정한 일상 한국어 평서문으로 작성하세요.`;
}

// 한국어 고맥락 찰떡 의도 복원 + 상황별 답변 그릇 설계 + 4대 형식 감지기
const TACIT_DEICTIC_RE = /(?:^|[\s"'.,!?])(?:이거|그거|저거|아까\s*그|방금\s*그|거기|여기)(?=$|[\s"'.,!?은는이가을를도만랑와과에의로])/u;
const TACIT_SYMPTOM_RE = /(?:왜\s*이래|이상해|이상한데|답답해|답답한데|별로야|어색해|지저분해|안\s*돼|안\s*먹혀|고장|느려|버벅|허전해|한눈에\s*안)/;
const TACIT_DELEGATE_RE = /(?:알아서\s*해|좋은\s*대로|깔끔하게\s*(?:해|좀)|손\s*좀\s*봐|손봐\s*줘|제대로\s*해|마무리\s*해)/;
const COMPARE_INTENT_RE = /(?:비교|차이점?|장단점|어느\s*(?:게|쪽|것)|어떤\s*(?:게|쪽|방식)이\s*(?:더|나을|좋을)|선택지|대안|\bvs\b|A와\s*B)/i;
const STEP_GUIDE_INTENT_RE = /(?:순서(?:대로)?|절차|단계별|방법(?:을|좀)?\s*알려|따라\s*할|어떻게\s*(?:해야|진행|사용|설정|실행|설치))/i;
const CONSULT_INTENT_RE = /(?:너의\s*의견|네\s*생각|어떻게\s*생각|어떻게\s*하면\s*좋을까|추천해|조언|판단해|고민인데|의견은\s*어때)/i;
const DEEP_DETAIL_RE = /(?:deep|자세히|상세히|깊이|전부|분석|설명해|알려\s*줘|정리해)/i;
const TABLE_LINE_RE = /^\s*\|.*\|\s*$/;
const LIST_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+\S/;

export function analyzeTacitKoreanPrompt(prompt) {
  if (typeof prompt !== "string" || !prompt.trim()) return { isTacit: false, signals: [] };
  const s = prompt.trim().slice(0, 400);
  const signals = [];
  if (s.length <= 80 && TACIT_DEICTIC_RE.test(s)) signals.push("지시어 생략");
  if (TACIT_SYMPTOM_RE.test(s)) signals.push("체감 불만 표현");
  if (TACIT_DELEGATE_RE.test(s)) signals.push("포괄 일임");
  return { isTacit: signals.length > 0, signals };
}
export function classifyDiscourseIntent(prompt) {
  const s = typeof prompt === "string" ? prompt.trim().slice(0, 400) : "";
  if (COMPARE_INTENT_RE.test(s)) {
    return {
      intent: "option_compare",
      label: "비교·선택",
      blueprint: "비교·선택 질문이므로 속생각 마지막 문장에서 비교 기준을 정하고, 본문은 한 줄 추천 결론 뒤에 한눈에 대조되는 간결한 표(또는 번호 목록)와 짧은 판단 근거만 제시하세요.",
    };
  }
  if (STEP_GUIDE_INTENT_RE.test(s) && !CONSULT_INTENT_RE.test(s)) {
    return {
      intent: "step_guide",
      label: "절차 안내",
      blueprint: "절차 안내 질문이므로 속생각 마지막 문장에서 꼭 필요한 행동 단계만 추리고, 본문은 한 줄 요약 뒤에 번호 매긴 짧은 순서 목록으로 안내하세요.",
    };
  }
  if (CONSULT_INTENT_RE.test(s)) {
    return {
      intent: "decision_consult",
      label: "의견·판단 자문",
      blueprint: "의견·판단 자문 질문이므로 속생각 마지막 문장에서 분명한 입장과 핵심 근거를 정하고, 첫 문장에 결론을 못 박은 뒤 문단 첫 문장만 읽어도 흐름이 보이게 쓰고 사용자 결정 질문은 마지막 독립 문단으로 분리하세요.",
    };
  }
  if (s.length > 0 && s.length <= 32 && !isExplicitTechnicalRequest(s) && !DEEP_DETAIL_RE.test(s)) {
    return {
      intent: "brief_confirm",
      label: "짧은 확인·지시",
      blueprint: "짧은 확인·실행 요청이므로 속생각 마지막 문장에서 불필요한 배경 부연을 덜어내고, 본문은 결론과 체감 결과·다음 할 일만 두세 문장 이내로 시원하게 답하세요.",
    };
  }
  return {
    intent: "exec_or_explain",
    label: "일반 보고·설명",
    blueprint: "속생각 마지막 문장에서 이번 답변에 가장 알맞은 그릇(단문 결론, 두괄식 짧은 문단, 비교 표, 번호 절차)과 생략할 당연한 배경을 먼저 고르고, 첫 문장 결론과 독립된 질문 문단으로 읽기 편하게 답하세요.",
  };
}
export function buildDiscourseBlueprintHint(prompt, contextHint = "") {
  const tacit = analyzeTacitKoreanPrompt(prompt);
  const disc = classifyDiscourseIntent(prompt);
  const lines = [];
  if (tacit.isTacit) {
    const ctx = contextHint ? `(${contextHint})` : "";
    lines.push(`[찰떡 의도 복원] 생략·구어 지시(${tacit.signals.join(", ")}) 감지. 성급히 되묻지 말고 첫 한국어 속생각 문단에서 직전 맥락${ctx}을 바탕으로 생략된 대상·체감 불편 원인·가장 안전한 완수 기준을 구체적 목표로 스스로 복원해 실행하세요(비가역 위험일 때만 한 줄 확인).`);
  }
  lines.push(`[한국어 사고→답변 설계] ${disc.blueprint}`);
  return lines.join("\n");
}
export function analyzeDiscourseStructure(rawText, { prompt = "" } = {}) {
  const empty = { status: "clean", score: 0, findings: [], summary: "", intent: "exec_or_explain" };
  if (typeof rawText !== "string" || !rawText.trim()) return empty;
  if (isExplicitForeignRequest(prompt)) return empty;
  const clipped = rawText.length > MAX_PROSE_SCAN_CHARS ? rawText.slice(0, MAX_PROSE_SCAN_CHARS) : rawText;
  const disc = classifyDiscourseIntent(prompt);
  const tacit = analyzeTacitKoreanPrompt(prompt);
  const techAllowed = isExplicitTechnicalRequest(prompt);
  let inFence = false, hasTable = false, hasList = false;
  const blocks = [];
  let cur = [];
  const flush = () => { if (cur.length) { blocks.push(cur); cur = []; } };
  for (const line of clipped.split(/\r?\n/)) {
    const t = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(t)) { inFence = !inFence; flush(); continue; }
    if (inFence) continue;
    if (!t) { flush(); continue; }
    if (TABLE_LINE_RE.test(t)) { hasTable = true; flush(); continue; }
    if (t.startsWith(">")) { flush(); continue; }
    if (LIST_LINE_RE.test(t)) { hasList = true; flush(); continue; }
    if (/^#{1,6}\s+/.test(t)) { flush(); continue; }
    cur.push(t);
  }
  flush();

  const proseParas = blocks.map((ls) => ls.join(" ").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\bhttps?:\/\/\S+/gi, "").trim()).filter(Boolean);
  const totalChars = proseParas.reduce((a, p) => a + p.length, 0);
  const findings = [];
  const add = (id, weight, label, sample = "") => findings.push({ id, weight, label, sample: String(sample).trim().slice(0, 40) });

  // 1. 벽돌 줄글 감지 (단일 산문 문단 380자 이상 또는 7문장 이상)
  const wallPara = proseParas.find((p) => p.length >= 380 || p.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length >= 8).length >= 7);
  if (wallPara) add("wall_of_text", 2, "긴 벽돌 문단 나눔 부족", `${wallPara.length}자 단일 문단`);

  // 2. 짧은 확인 질문에 과잉 장황한 분량
  if (disc.intent === "brief_confirm" && !techAllowed && !tacit.isTacit && (totalChars >= 550 || proseParas.length >= 4)) {
    add("verbose_for_brief_query", 2, "단순 확인 대비 장황한 분량", `${proseParas.length}문단 ${totalChars}자`);
  }

  // 3. 비교·선택 질문인데 표·목록 없이 통줄글로 뭉갬 (한국어 2문단 이상 ~200자 기준)
  if (disc.intent === "option_compare" && totalChars >= 200 && !hasTable && !hasList) {
    add("missing_comparison_structure", 2, "비교 질문에 표·항목 구분 누락", `${totalChars}자 통줄글`);
  }

  // 4. 사용자 결정 질문이 긴 설명 문단 끝에 파묻힘 (한국어 150자 이상 응답에서 3문장 이상 설명 끝에 질문 혼재)
  const lastPara = proseParas[proseParas.length - 1] ?? "";
  if (totalChars >= 150 && /\?\s*$/.test(lastPara)) {
    const lastSents = lastPara.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length >= 6);
    if (lastPara.length >= 160 || (lastSents.length >= 3 && !/\?\s*$/.test(lastSents[0]))) {
      add("buried_user_decision", 2, "판단 질문이 긴 설명 문단에 매몰됨", `${lastSents.length}문장 ${lastPara.length}자`);
    }
  }

  const score = findings.reduce((sum, f) => sum + f.weight, 0);
  const status = score >= 2 ? "structure_needs_polish" : "clean";
  const summary = findings.slice(0, 3).map((f) => (f.sample ? `${f.label}(${f.sample})` : f.label)).join(", ");
  return { status, score, findings, summary, intent: disc.intent };
}
export function formatDiscourseFeedback(result, { blocking = false } = {}) {
  const details = result?.summary || "답변 형식 불균형";
  if (blocking) {
    return `[답변 구성 점검] 방금 초안의 구성이 읽기 불편합니다(${details}). 내용은 유지하되 질문 성격에 맞게 문단을 나누거나 간결한 표로 정리하고, 사용자가 결정할 질문은 마지막 독립 문단으로 떼어 딱 한 차례 다듬으세요.`;
  }
  return `[답변 구성 점검] 방금 응답의 형식이 질문 성격과 어긋났습니다(${details}). 다음 답변부터는 속생각 마지막 문장에서 답변 그릇(단문·짧은 두괄식 문단·비교 표·독립 질문 문단)을 먼저 정하고 작성하세요.`;
}
