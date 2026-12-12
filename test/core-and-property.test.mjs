// 코어 경계 계약 + 고정 시드 속성 불변식 퍼저 (쉘 분류·체크포인트 분할 항등식·경로 탈출 방어)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanGitEnv, hasUnsafePathSymlink, normalizeRelPath, openNoFollowRead,
  safeParseJson, withFileLock, writeFileAtomic,
} from "../scripts/core/io.mjs";
import {
  analyzeDiscourseStructure, analyzeField, analyzeHumanProse, analyzeTacitKoreanPrompt, analyzeUiLabel,
  buildDiscourseBlueprintHint, classifyDiscourseIntent, extractUiLabels, formatDiscourseFeedback,
  formatProseFeedback, isExplicitForeignRequest, isExplicitStrictProseRequest, isExplicitTechnicalRequest,
  resolveEffectiveProseMode, sanitizeInvisibleChars,
} from "../scripts/core/guard.mjs";
import { consumeMcpContext, HOSTS, issueMcpContext, normalizeHookInput, unwrapArgs } from "../scripts/host/host.mjs";
import { isExemptDocOrAssetPath, isSafeCustomRegex } from "../scripts/governance/constants.mjs";
import { classifyCommand, isStrictlyReadOnlyShell, readTurnLedger } from "../scripts/governance/fact-ledger.mjs";

function makePrng(seed = 20261207) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(1664525, s) + 1013904223) >>> 0; return s / 0x100000000; };
}

test("코어: 한국어 가드·UI 라벨·ReDoS 차단·프로토타입 오염·심링크/잠금 방어", () => {
  assert.equal(analyzeField("content", "이 변경은 핵심 경로를 안전하게 정리합니다.").status, "korean");
  assert.equal(analyzeField("content", "This change updates all verification pipelines and removes redundant guards.").status, "drifted");
  assert.equal(isExplicitForeignRequest("영어로 번역해 줘"), true);
  assert.equal(isExplicitForeignRequest("영어로 답변하지 마"), false);
  assert.equal(analyzeUiLabel("단위 테스트 실행").status, "korean");
  assert.equal(analyzeUiLabel("Run unit tests").status, "drifted");
  assert.deepEqual(extractUiLabels("update_steps", { steps: [{ title: "단계 확인" }] }), ["단계 확인"]);
  assert.deepEqual(extractUiLabels("update_steps", null), [], "null args에서도 크래시 없이 빈 배열 반환");

  assert.equal(isSafeCustomRegex("^scripts/[a-z]+\\.mjs$"), true);
  assert.equal(isSafeCustomRegex("(a+)+$"), false);
  assert.equal(isSafeCustomRegex("(a|aa)+$"), false);
  const parsed = safeParseJson('{"__proto__":{"polluted":1},"ok":true}', {});
  assert.equal(parsed.ok, true);
  assert.equal(({}).polluted, undefined);

  const dir = mkdtempSync(join(tmpdir(), "hstack-core-"));
  try {
    const target = join(dir, "real.txt");
    const link = join(dir, "link.txt");
    writeFileAtomic(target, "hello", 0o600);
    symlinkSync(target, link);
    assert.equal(openNoFollowRead(target), "hello");
    assert.equal(openNoFollowRead(link), null);
    assert.equal(hasUnsafePathSymlink(link), true);
    assert.throws(() => writeFileAtomic(link, "x"));

    const val = withFileLock(join(dir, ".lock"), () => 42);
    assert.equal(val, 42);

    // 잠금 해제 TOCTOU 방어: owner.json이 교체/부재 상태면 타인의 잠금 디렉터리를 삭제하지 않아야 함
    const toctouLock = join(dir, ".toctou.lock");
    withFileLock(toctouLock, () => { rmSync(join(toctouLock, "owner.json"), { force: true }); });
    assert.equal(hasUnsafePathSymlink(toctouLock), false);
    assert.equal(openNoFollowRead(join(toctouLock, "owner.json")), null);
    // owner.json 없는 새 보유자의 디렉터리 자체는 보존되어야 함
    let lockStillExists = false;
    try { mkdirSync(toctouLock); } catch (e) { if (e?.code === "EEXIST") lockStillExists = true; }
    assert.equal(lockStillExists, true, "owner.json이 없는 잠금 디렉터리를 이전 보유자가 삭제하면 안 됨");
    rmSync(toctouLock, { recursive: true, force: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("호스트: 양 호스트 정규화, 이중 직렬화 언래핑, 1회용 MCP 토큰 소비·재사용 차단", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-host-"));
  try {
    const tok = issueMcpContext("verify_completion", { conversationId: "c1", cwd: dir, transcriptPath: join(dir, "t.jsonl") }, dir);
    const consumed = consumeMcpContext("verify_completion", tok, dir);
    assert.equal(consumed?.conversationId, "c1");
    assert.equal(consumeMcpContext("verify_completion", tok, dir), null, "1회 소비된 토큰은 재사용 불가");
    assert.equal(consumeMcpContext("manage_handoff", "0".repeat(64), dir), null);

    const squadTok = issueMcpContext("manage_squad", { conversationId: "c-sq", cwd: dir, transcriptPath: join(dir, "t.jsonl") }, dir);
    assert.equal(consumeMcpContext("manage_squad", squadTok, dir)?.conversationId, "c-sq");
    assert.equal(consumeMcpContext("manage_squad", squadTok, dir), null, "1회 소비된 manage_squad 토큰은 재사용 불가");
    const clSquad = normalizeHookInput({ hook_event_name: "PreToolUse", session_id: "s-sq", tool_name: "mcp__plugin_hstack_gate__manage_squad", tool_input: { action: "runners" } });
    assert.equal(clSquad.toolName, "mcp_hstack_gate_manage_squad");

    const un = unwrapArgs({ dryRun: "true", Path: '"src/a.mjs"', Target: '"x"' });
    assert.equal(un.dryRun, true);
    assert.equal(un.Path, "src/a.mjs");
    const cl = normalizeHookInput({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "node --test" } });
    assert.equal(cl.host, HOSTS.CLAUDE);
    assert.equal(cl.toolName, "run_command");
    assert.equal(normalizeHookInput("null").toolName, "", '문자열 "null" 입력에서도 크래시 금지');
    assert.equal(normalizeHookInput("[]").toolName, "", '문자열 "[]" 입력에서도 크래시 금지');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("속성 불변식 퍼저 1: 쉘 명령 분류기 — 위험 구문·주입·비실행 플래그는 200개 무작위 조합에서 절대 verification 불가", () => {
  const rng = makePrng(101);
  const runners = ["node --test", "pytest", "npm test", "go test ./...", "cargo test"];
  const hazards = ["; id", "| cat", "|| true", "& false", "> out.txt", "$(id)", "`id`", "&& git -c core.pager=sh status", "&& node -e '1'", " --help", " --version", " --dry-run"];
  for (let i = 0; i < 200; i++) {
    const base = runners[Math.floor(rng() * runners.length)];
    const haz = hazards[Math.floor(rng() * hazards.length)];
    const cmd = `${base}${haz}`;
    assert.notEqual(classifyCommand(cmd), "verification", `위험 명령이 verification으로 분류됨: ${cmd}`);
  }
  assert.equal(classifyCommand("node --test && node test/tiers.mjs fast"), "verification");
  assert.equal(classifyCommand("git log --oneline | head -5"), "readonly");
  assert.equal(isStrictlyReadOnlyShell("git status && ls -la"), true);
  assert.equal(isStrictlyReadOnlyShell("git -c core.fsmonitor=sh status"), false);
  // 독립 감사 회귀 방어: 위험 플래그·붙여쓰기 -c·비실행 테스트 플래그 차단
  for (const dangerous of [
    "git branch -D main", "git tag -d v1", "git remote add x http://a",
    "find . -delete", "find . -exec rm {} +", "perl -i -pe 's/a/b/' x",
    "git -ccore.pager=sh status", "node --test && find . -delete",
    "make -n test", "make -f evil.mk test", "go test -list . ./...", "ctest -N", "vitest list",
  ]) {
    assert.notEqual(classifyCommand(dangerous), "verification", `위험/비실행 명령이 verification 통과: ${dangerous}`);
    assert.equal(isStrictlyReadOnlyShell(dangerous), false, `위험 명령이 readonly 통과: ${dangerous}`);
  }
});

test("속성 불변식 퍼저 2: 트랜스크립트 체크포인트 분할 항등식 — 임의 분할 지점에서 전체 스캔 === 증분 스캔", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-prop-cp-"));
  const dataDir = join(dir, "data");
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: cleanGitEnv() });
    const rows = [
      { step_index: 0, type: "USER_INPUT", content: "수정 후 검증" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: [{ id: "r1", name: "read_file", args: { Path: "src/a.mjs" } }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "r1", status: "DONE", content: "ok" },
      { step_index: 3, type: "PLANNER_RESPONSE", content: "실패편집", tool_calls: [{ name: "edit_file", args: { Path: "src/fail.mjs" } }] },
      { step_index: 4, type: "GENERIC", toolName: "edit_file", status: "ERROR", error: "not found", content: "" },
      { step_index: 5, type: "PLANNER_RESPONSE", content: "성공편집", tool_calls: [{ id: "w1", name: "edit_file", args: { Path: "src/a.mjs" } }] },
      { step_index: 6, type: "GENERIC", tool_call_id: "w1", status: "DONE", content: "ok" },
      { step_index: 7, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "v1", name: "run_command", args: { CommandLine: "node --test" } }] },
      { step_index: 8, type: "GENERIC", tool_call_id: "v1", status: "DONE", content: "Command exited with code 0." },
    ];
    const tpFull = join(dir, "full.jsonl");
    writeFileSync(tpFull, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const expected = readTurnLedger(tpFull, dir, { dataDir: null });
    assert.deepEqual(expected.modifiedFiles, ["src/a.mjs"]);

    for (let split = 1; split < rows.length; split++) {
      const tp = join(dir, `split-${split}.jsonl`);
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(tp, rows.slice(0, split).map((r) => JSON.stringify(r)).join("\n") + "\n");
      readTurnLedger(tp, dir, { dataDir });
      writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const inc = readTurnLedger(tp, dir, { dataDir });
      assert.deepEqual(inc.modifiedFiles, expected.modifiedFiles, `split=${split} modifiedFiles 불일치`);
      assert.deepEqual(inc.inspectedFiles, expected.inspectedFiles, `split=${split} inspectedFiles 불일치`);
      assert.equal(inc.lastWriteStepIndex, expected.lastWriteStepIndex, `split=${split} lastWriteStepIndex 불일치`);
      assert.equal(inc.lastVerifyStepIndex, expected.lastVerifyStepIndex, `split=${split} lastVerifyStepIndex 불일치`);
    }

    // 개행 없는 마지막 줄 증분 파싱 시 중복 파싱 금지
    const noNlTp = join(dir, "nonl.jsonl");
    const firstPart = rows.slice(0, 8).map((r) => JSON.stringify(r)).join("\n") + "\n" + JSON.stringify(rows[8]);
    writeFileSync(noNlTp, firstPart);
    readTurnLedger(noNlTp, dir, { dataDir });
    writeFileSync(noNlTp, firstPart + "\n");
    const afterNl = readTurnLedger(noNlTp, dir, { dataDir });
    assert.equal(afterNl.verificationCommands.length, 1, "개행 추가 후 직전 이벤트가 중복 파싱되면 안 됨");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("속성 불변식 퍼저 3: 경로 정규화 및 면제 경로 탈출 불가 불변식", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-prop-path-"));
  try {
    const escapes = ["../README.md", "/etc/passwd", "docs/../../scripts/stop.mjs", "docs\\..\\..\\a.mjs", "../outside/docs/a.md"];
    for (const p of escapes) {
      assert.equal(isExemptDocOrAssetPath(p), false, `탈출 경로가 면제되면 안 됨: ${p}`);
      const rel = normalizeRelPath(p, dir);
      assert.ok(rel.startsWith("..") || rel.startsWith("/"), `외부 경로가 내부 상대경로로 축소됨: ${p} -> ${rel}`);
    }
    assert.equal(isExemptDocOrAssetPath("README.md"), true);
    assert.equal(isExemptDocOrAssetPath("docs/guide.md"), true);
    assert.equal(isExemptDocOrAssetPath("scripts/stop.mjs"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("인간 문체 가드: 투명 문자 정리·기술/엄격 요청 판별·S1/S2 기계 지문 탐지 및 오탐 0% 검증", () => {
  assert.equal(sanitizeInvisibleChars("안녕\u200B하\uFEFF세요\u00A0반갑습니다"), "안녕하세요 반갑습니다");
  assert.equal(isExplicitTechnicalRequest("실행할 명령어와 코드 보여줘"), true);
  assert.equal(isExplicitTechnicalRequest("지금 상태가 괜찮은지 알려줘"), false);
  assert.equal(isExplicitStrictProseRequest("AI 티 없이 사람이 쓴 것처럼 다듬어 줘"), true);
  assert.equal(isExplicitStrictProseRequest("오늘 일정 정리해 줘"), false);
  assert.equal(resolveEffectiveProseMode({ proseMode: "advisory" }, "일반 질문", {}), "advisory");
  assert.equal(resolveEffectiveProseMode({ proseMode: "advisory" }, "사람이 쓴 것처럼 다듬어 줘", {}), "strict");
  assert.equal(resolveEffectiveProseMode({ proseMode: "advisory" }, "일반 질문", { HSTACK_PROSE_MODE: "strict" }), "strict");
  assert.equal(resolveEffectiveProseMode({ proseMode: "strict" }, "일반 질문", { HSTACK_PROSE_MODE: "off" }), "off");

  // S1 결정적 기계 지문: 접대 첫 문장, 고객센터 끝 문장, 긴 줄표, 세미콜론, 부정 대조, 미요청 기술 용어·코드 블록
  const s1Samples = [
    "좋은 질문입니다! 바로 핵심을 정리해 드리겠습니다.",
    "작업이 끝났습니다. 추가로 궁금하신 점이 있다면 언제든 말씀해 주세요!",
    "이번 조정은 안정성을 높입니다 — 전체 흐름도 매끄러워집니다.",
    "먼저 상태를 확인합니다; 이어서 저장을 마칩니다.",
    "단순히 속도가 느린 것이 아니라 구조 전체의 문제입니다.",
    "SHA-256 해시와 TOCTOU 뮤텍스 안전장치를 적용했습니다.",
    "아래처럼 처리했습니다.\n```js\nconsole.log(1);\n```",
  ];
  for (const sample of s1Samples) {
    const r = analyzeHumanProse(sample, { prompt: "결과만 쉽게 알려줘" });
    assert.equal(r.status, "slop_detected", `S1 미탐지: ${sample}`);
    assert.equal(r.severity, "S1", `S1 심각도 불일치: ${sample}`);
    assert.ok(formatProseFeedback(r, { blocking: true }).includes("[인간 문체 점검]"));
  }

  // 명시적 코드/명령어 요청 시 기술 용어와 코드 블록은 자동 면제
  const techOk = analyzeHumanProse("실행할 명령어는 아래와 같습니다.\n```bash\nnode test/tiers.mjs fast\n```", {
    prompt: "실행할 명령어와 코드 보여줘",
  });
  assert.equal(techOk.status, "clean", `기술 요청 면제 실패: ${JSON.stringify(techOk)}`);

  // S2 복합 기계 지문: 굵은 라벨 도배 + 직역 어휘/상투어 + 기계적 순서 열거
  const s2Bold = [
    "- **원인 파악:** 동시 요청이 겹쳤습니다.",
    "- **해결 방법:** 순서를 잡았습니다.",
    "- **기대 효과:** 안정성이 좋아집니다.",
    "이는 매우 중요한 의미를 지닙니다.",
  ].join("\n");
  assert.equal(analyzeHumanProse(s2Bold, { prompt: "설명해 줘" }).status, "slop_detected");

  const s2TriadCalque = "첫째, 속도가 빨라집니다. 둘째, 오류가 줄어듭니다. 셋째, 이 시장을 세 가지 렌즈로 보면 시사하는 바가 큽니다.";
  assert.equal(analyzeHumanProse(s2TriadCalque, { prompt: "설명해 줘" }).status, "slop_detected");

  // 깨끗한 인간 전문가 일상 한국어 산문은 오탐 0%
  const cleanProse = [
    "두 작업이 같은 기록을 동시에 덮어쓰려다 앞선 내용이 지워진 것이 원인입니다. 먼저 들어온 요청이 저장을 마칠 때까지 다음 요청이 잠깐 기다리도록 순서를 잡아 두었습니다.",
    "같은 상황을 여러 차례 반복해 확인했고 모두 정상으로 마쳤으니, 별도 조치 없이 그대로 쓰시면 됩니다.",
  ].join("\n\n");
  const cleanRes = analyzeHumanProse(cleanProse, { prompt: "어떻게 해결됐는지 알려줘" });
  assert.equal(cleanRes.status, "clean", `정상 산문 오탐: ${JSON.stringify(cleanRes)}`);
});

test("한국어 사고-담화 브리지: 찰떡 의도 복원·상황별 5분류 설계도·4대 형식 실패 탐지 및 오탐 0%", () => {
  // 1. 생략·구어·체감 불만("개떡 발화") 판별
  const tacit = analyzeTacitKoreanPrompt("이거 왜 이래 좀 이상한데 깔끔하게 손좀 봐줘");
  assert.equal(tacit.isTacit, true);
  assert.ok(tacit.signals.length >= 2);
  assert.equal(analyzeTacitKoreanPrompt("매달 1일 오전 9시에 매출 요약 표를 생성하는 일정을 등록해 줘").isTacit, false);

  // 2. 상황별 답변 그릇 5분류 + 설계도 힌트
  assert.equal(classifyDiscourseIntent("지금 바로 써도 돼?").intent, "brief_confirm");
  assert.equal(classifyDiscourseIntent("세 가지 방식의 장단점을 비교해 줘").intent, "option_compare");
  assert.equal(classifyDiscourseIntent("설치하고 실행하는 순서 알려줘").intent, "step_guide");
  assert.equal(classifyDiscourseIntent("너의 의견은 어때? 어떻게 하면 좋을까?").intent, "decision_consult");
  assert.equal(classifyDiscourseIntent("방금 바꾼 설정이 어떻게 작동하는지 전체 흐름을 설명해 줘").intent, "exec_or_explain");

  const hint = buildDiscourseBlueprintHint("아까 그거 너무 답답한데 알아서 깔끔하게 해봐", "최근 수정 2건");
  assert.ok(hint.includes("[찰떡 의도 복원]") && hint.includes("최근 수정 2건"));
  assert.ok(hint.includes("[한국어 사고→답변 설계]"));

  // 3. 4대 형식 실패 탐지
  const wallText = "첫 번째 항목을 점검하면서 여러 가지 배경을 길게 늘어놓습니다. ".repeat(18);
  const wallRes = analyzeDiscourseStructure(wallText, { prompt: "설명해 줘" });
  assert.equal(wallRes.status, "structure_needs_polish");
  assert.ok(wallRes.findings.some((f) => f.id === "wall_of_text"));
  assert.ok(formatDiscourseFeedback(wallRes).includes("[답변 구성 점검]"));

  const verboseForBrief = [
    "우선 전체 배경부터 차근차근 설명해 드리겠습니다. 지난번 작업에서는 여러 가지 항목을 차례대로 점검하며 하나씩 정리했습니다.",
    "두 번째로 세부 설정을 맞추는 과정에서도 다양한 예외 상황을 확인했고 내부 상태가 서로 꼬이지 않도록 순서를 맞추었습니다.",
    "세 번째로 모든 환경에 똑같이 반영되도록 동기화를 진행했고 각 항목의 정상 동작 여부까지 빠짐없이 기록해 두었습니다.",
    "마지막으로 전체 결과를 다시 살펴보니 이상이 없어 지금 바로 사용하셔도 문제가 없다는 결론에 도달했습니다.",
  ].join("\n\n");
  const verbRes = analyzeDiscourseStructure(verboseForBrief, { prompt: "지금 바로 써도 돼?" });
  assert.equal(verbRes.status, "structure_needs_polish");
  assert.ok(verbRes.findings.some((f) => f.id === "verbose_for_brief_query"));

  const compareBlob = [
    "첫 번째 방식은 평소에 대화를 끊지 않고 뒤에서 조용히 문체를 잡아 주어 속도가 빠르다는 장점이 있습니다. 다만 중요한 외부 문서를 쓸 때는 한 번 더 잡아 주는 안전장치가 부족할 수 있어 아쉬움이 남습니다.",
    "두 번째 방식은 평상시에는 빠르게 답하되 중요한 글에서만 한 차례 정밀하게 다듬어 주어 속도와 완성도를 모두 챙길 수 있습니다. 세 번째 방식은 지침만 적어 두는 구조라 대화가 길어지면 금세 원래 습관으로 돌아가는 단점이 뚜렷합니다.",
  ].join("\n\n");
  const cmpRes = analyzeDiscourseStructure(compareBlob, { prompt: "세 가지 방식의 장단점을 비교해 줘" });
  assert.equal(cmpRes.status, "structure_needs_polish");
  assert.ok(cmpRes.findings.some((f) => f.id === "missing_comparison_structure"));

  const buriedDecision = [
    "작업은 모두 정상으로 마쳤습니다.",
    "지금 바뀐 규칙은 두 가지 방식으로 굴러가며 평소에는 속도를 지키고 요청할 때만 한 번 더 다듬습니다. 기존 기록과도 충돌이 없고 전체 안전 확인까지 깔끔하게 통과했습니다. 이제 이 설정을 그대로 모든 환경에 동기화할지 아니면 기본 문서만 먼저 적용할지 어느 쪽으로 진행할까요?",
  ].join("\n\n");
  const burRes = analyzeDiscourseStructure(buriedDecision, { prompt: "진행 상황 알려줘" });
  assert.equal(burRes.status, "structure_needs_polish");
  assert.ok(burRes.findings.some((f) => f.id === "buried_user_decision"));

  // 4. 잘 설계된 전문가 답변(두괄식 + 표 + 독립 질문 문단)은 오탐 0%
  const wellStructured = [
    "두 번째 방식이 속도와 완성도 균형이 가장 좋습니다.",
    "| 방식 | 장점 | 아쉬운 점 |\n| :--- | :--- | :--- |\n| 기본 자동 교정 | 빠름 | 중요 문서 1회 다듬기 없음 |\n| 이중 모드 | 빠르고 정밀함 | 설정 항목 하나 추가 |\n| 지침만 적용 | 단순함 | 긴 대화에서 흐려짐 |",
    "이 구성으로 바로 적용해 드릴까요?",
  ].join("\n\n");
  assert.equal(analyzeDiscourseStructure(wellStructured, { prompt: "세 가지 방식의 장단점을 비교해 줘" }).status, "clean");
});

test("한국어 사고와 한글 표기 구분: 아라비아 숫자·버전·영문 약어·고유명사·식별자를 포함한 한국어 사고는 korean 통과, 영어 문장·절 추론은 drifted 탐지", () => {
  const koThinkingWithNotation = [
    "이 추론과 생각 요약은 반드시 한국어로만 작성한다. OMH의 google-ai-ultra 연결과 gemini-3.5-flash-lite 응답을 v1.0.1 기준 18/18 테스트(3587ms)로 확인한다.",
    "이 추론과 생각 요약은 반드시 한국어로만 작성한다. Antigravity에서 PreInvocation과 Stop을 거칠 때 Hermes는 OAuth PKCE 토큰으로 동작하고, R6와 TIER_0 규칙이 fact-ledger.mjs와 verify-trees에서 정상 적용되는지 점검한다.",
  ].join("\n\n");
  assert.equal(analyzeField("thinking", koThinkingWithNotation).status, "korean", "아라비아 숫자·약어·고유명사·식별자가 섞인 한국어 사고는 korean으로 통과해야 함");

  const denseKoThinking = "이 추론과 생각 요약은 반드시 한국어로만 작성한다. OMH의 google-ai-ultra와 gemini-3.5-flash-lite, Antigravity PreInvocation, OAuth PKCE, MCP CLI 설정을 확인한다.";
  assert.equal(analyzeField("thinking", denseKoThinking).status, "korean", "영문 고유명사·모델명·약어 밀도가 높은 한국어 문장도 한국어 사고로 통과해야 함");

  const koReplyWithProperNouns = "Google AI Ultra 계정을 OMH에 연결했고 v1.0.1 기준 18건 시험과 15개 진단 항목을 3.5초 만에 모두 통과했습니다.";
  assert.equal(analyzeField("content", koReplyWithProperNouns).status, "korean", "아라비아 숫자와 영문 고유명사가 포함된 한국어 응답은 korean으로 통과해야 함");

  const enThinkingDrift = "이 추론과 생각 요약은 반드시 한국어로만 작성한다. Let me check the implementation because we should verify that the token is valid before returning the final response.";
  assert.equal(analyzeField("thinking", enThinkingDrift).status, "drifted", "영어 문장·절로 사고한 추론은 여전히 drifted로 탐지되어야 함");
});
