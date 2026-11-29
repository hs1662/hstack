import assert from "node:assert/strict";
import { test } from "node:test";
import { detectHamTrigger } from "../scripts/ham/detect.mjs";

const expectMode = (inputs, mode, why) => {
  for (const text of inputs) {
    const result = detectHamTrigger(text);
    assert.equal(result.mode, mode, `${JSON.stringify(text)} -> ${result.mode}/${result.why}`);
    if (why) assert.equal(result.why, why, JSON.stringify(text));
  }
};
const expectOff = (inputs, why) => expectMode(inputs, "none", why);
const expectOn = (inputs, why) => expectMode(inputs, "natural", why);

test("P1 explicit slash trigger at the start of the prompt", () => {
  expectMode(["/ham-mode 로그인 버그 고쳐", "/hstack:ham-mode", "  /HAM-MODE  리팩터링"], "explicit", "slash");
});

test("P2 manner particles attached to ham", () => {
  expectOn(["ham으로 해", "ham으로 해줘", "이번엔 ham으로 가자", "ham로 진행", "ham으로 꼼꼼하게 고쳐"], "josa");
});

test("P3 mode word, spaced or attached, Latin or Hangul", () => {
  expectOn(["ham모드", "ham 모드로 진행해", "햄모드로 처리해줘", "햄 모드로 처리해줘", "ham mode please"]);
});

test("P4 bare ham at the start, at the end of a Korean sentence, alone, or after a lead verb", () => {
  expectOn(["이 작업 ham", "(ham) 캐시 계층 정리", "ham, 테스트부터", "HAM: 결제 모듈 분리", "ham", "use ham for this task", "enable ham"], "bare");
});

test("P5 full-width letters normalize before matching", () => {
  expectOn(["ＨＡＭ으로 해"], "josa");
});

test("P6 the last candidate wins", () => {
  expectOn(["ham 말고 그냥 해. 아니다 ham으로 해"]);
});

test("N1 ham inside a longer word", () => {
  expectOff(["hammer로 못을 박자", "chamber 설계 검토", "GitHub PR 올려줘", "shame on me", "wham 효과음", "Hamilton 경로 탐색"]);
});

test("N2 N3 fenced code, closed or unclosed", () => {
  expectOff(["```\nham으로 해\n```", "~~~\nham\n~~~", "```\n미종결 펜스\nham으로 해"]);
});

test("N4 inline code spans", () => {
  expectOff(["`ham` 이 단어는 뭐야", "변수 `ham 으로 해` 를 지워"]);
});

test("N5 paths and URLs", () => {
  expectOff(["/usr/local/ham 경로 확인", "src/ham/index.mjs 열어줘", "https://example.com/ham 열어", "C:\\ham\\x 경로"]);
});

test("N6 identifiers and file names", () => {
  expectOff(["ham.mjs 파일 수정", "ham_mode 변수 이름 바꿔", "ham-mode 스킬 문서 고쳐", "ham2 서버", "ham::init 호출", "ham:8080 포트 확인", "ham.js", "ham:x"]);
});

test("N7 addresses and symbols", () => {
  expectOff(["ham@example.com 으로 보내", "#ham 태그", "$ham 값 출력", "ham=1 설정", "key:ham 값"]);
});

test("N8 markup inside the word", () => {
  expectOff(["<b>ham</b>으로 강조된 글자 설명"]);
});

test("N9 host-generated prompts", () => {
  expectOff(["<task-notification>ham으로 해</task-notification>", "<system-reminder>ham</system-reminder>", "[Request interrupted by user]"], "host");
});

test("N10 quoted text", () => {
  expectOff(["\"ham으로 해\"라는 문구를 번역해", "“ham으로 해”를 영어로", "'ham' 문자열 검색"]);
});

test("N11 blockquote lines", () => {
  expectOff(["> ham으로 해\n이 인용문 설명해줘"]);
});

test("N12 food sense in English prose", () => {
  expectOff(["I ate ham for lunch", "ham sandwich recipe", "cook with ham"]);
});

test("N13 negation before or after the candidate", () => {
  expectOff(["ham 말고 그냥 해", "ham 쓰지 마", "ham으로 하지 말고 직접 해", "ham 모드 말고 그냥 해", "without ham", "don't use ham", "do not enable ham", "never use ham mode here",
    "ham 모드말고 그냥 해", "햄 모드말고 그냥 해", "ham 모드없이 해", "don’t use ham", "don’t enable ham"], "negated");
});

test("N14 Hangul 햄 alone is food, not the mode", () => {
  expectOff(["햄", "햄버거 먹자", "햄 샌드위치", "햄으로 볶음밥", "그 햄은 맛있다"]);
});

test("N15 another slash command or a longer command name", () => {
  expectOff(["/hstack-preflight ham으로 해", "/ham-modex 테스트"], "other-slash");
});

test("N18 words that turn the mode off", () => {
  expectOff(["ham 모드 해제", "ham 모드 그만", "turn off ham mode", "ham mode off", "ham 대신 직접 고쳐", "ham 안 써", "disable ham", "stop ham mode",
    "ham으로 안해", "ham으로 안함", "ham으로 안할래", "ham 모드 안써", "ham으로 안씀", "ham 모드 안씀", "ham 모드 안켜고 그냥 해", "ham으로 안돼",
    "ham 모드 안부르고 그냥 해", "ham으로 안감", "ham 모드로 안감", "ham 모드 안주고 해", "ham 모드 안건드리고 해"], "negated");
});

test("a word starting with 안 after the candidate always reads as negation, nouns included", () => {
  // Fused 안 cannot be told from a noun by spelling (안감, 안주); the slash command still works.
  expectOff(["ham으로 안전하게 고쳐", "ham 모드 안에서 작업해"], "negated");
  expectMode(["/ham-mode 안전하게 고쳐"], "explicit", "slash");
});

test("N19 ham as the object of the work", () => {
  expectOff(["ham을 분류하는 코드 고쳐", "ham이 뭐야", "ham은 쓰지 마", "ham 데이터셋 정리해", "spam과 ham을 분류하는 코드 고쳐", "스팸 말고 ham으로 분류해", "update the ham modem driver", "spam ham 분류기 고쳐", "ham는 켜고 진행"]);
});

test("N20 double backticks and fences opened after list markers", () => {
  expectOff(["``ham`` 검색해", "- ```\n  ham으로 해\n  ```\n설명해줘", "1. ```\n   ham\n   ```"]);
});

test("non-string and empty input", () => {
  for (const value of [undefined, null, 42, {}, ""]) assert.deepEqual(detectHamTrigger(value), { mode: "none", why: "empty" });
});

test("E1 the 16,384-character boundary", () => {
  const tail = " ham으로 해";
  assert.equal(detectHamTrigger("x".repeat(16384 - tail.length) + tail).mode, "natural");
  assert.deepEqual(detectHamTrigger("x".repeat(16385 - tail.length) + tail), { mode: "none", why: "oversize" });
});

test("E2 adversarial inputs finish in linear time", () => {
  const inputs = [
    "`".repeat(16383), "\"a'".repeat(4000), "ham ".repeat(4000), "<".repeat(16000), "<a>".repeat(5000),
    "```\n" + "ham으로 해\n".repeat(1500), "ham" + "으로".repeat(5000), "(".repeat(16000) + "ham", "ham" + "!".repeat(16000),
    "\n".repeat(16000), "'".repeat(16000), "햄 ".repeat(8000), "not use ham ".repeat(1300),
    "`a``b```c".repeat(1800), "- ".repeat(8000) + "```", "` ".repeat(8000),
  ];
  for (const input of inputs) {
    const text = input.slice(0, 16384);
    const started = process.hrtime.bigint();
    detectHamTrigger(text);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 50, `${JSON.stringify(text.slice(0, 12))}… took ${ms.toFixed(1)} ms`);
  }
});
