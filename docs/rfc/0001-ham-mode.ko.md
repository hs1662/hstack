# RFC 0001: ham-mode

> 상태: 역사 기록. 이 문서는 v1 시절 설계 기록이며 현행 v2.0 구현과 다르다. 현행 구성과 계약은 [README.ko.md](../../README.ko.md)를 따른다.

- 상태: 초안 2판. 독립 검토 1회를 반영했다 (부록 B).
- 기준: `hstack` v0.5.1, 브랜치 `fix/audit-findings`의 커밋 `45798bc`
- 실측 환경: Claude Code 2.1.332, Antigravity CLI(`agy`) 1.5.20, Node v22.23.5, git 2.43.0
- 작성일: 2026-11-29

목표는 프롬프트 한 마디로 작업을 나누고 실행 방식을 정해 끝까지 수행하는 `ham-mode`를 `hstack`에 얹는 것이다. 새 엔진은 만들지 않는다. 추가하는 것은 판정 모듈 다섯, MCP 도구 하나, 훅 기록 하나, 스킬 문서 하나, 설치 스크립트 하나다.

각 주장에는 근거 등급을 붙인다. `실측`은 이 문서를 쓰면서 직접 실행해 확인한 것이다. `코드`는 저장소의 해당 줄을 읽어 확인한 것이다. `내장 문서`는 설치된 `agy` 실행 파일에 든 훅 문서에서 읽은 것이다. `문서`는 호스트 공식 문서의 검색 요약에서 확인한 것이다. `미확인`은 6절에 모았다.

## 0. 범위와 실측으로 고친 전제

### 0.1 요구서의 전제 가운데 바꾼 것

| 요구서의 전제 | 확인 결과 | 설계에 준 영향 |
| --- | --- | --- |
| `agy` 주입은 `ephemeralMessage`로 한다. | `agy` 1.5.20 내장 훅 문서는 `ephemeralMessage`를 지원 중단으로 표기하고 `systemMessage`를 쓰라고 한다 (내장 문서). | 양 호스트 모두 지금 쓰는 `injectSteps[].systemMessage.systemMessage` 한 경로만 쓴다. 호스트별 분기는 `scripts/host/hook-response.mjs:29` 한 곳에 그대로 둔다. |
| 영수증은 파일 변경 턴에만 작동해야 한다. | `scripts/stop.mjs:101`의 게이트는 이미 `turnWrittenFiles.size > 0` 또는 셸 쓰기가 있을 때만 걸린다 (코드). | Stop 훅은 고치지 않는다. 영수증은 `verify_completion`의 증거 방식 하나로 넣는다. |
| `verify_completion`이 16KB 출력 절단을 겪는다. | 절단 지점은 `scripts/host/claude-transcript.mjs:181`이다. 성공한 명령 출력이 16,384자 이상이면 결과를 통째로 버린다 (코드). | 계획이 있는 턴에서는 검증 실행의 성공과 실패를 훅이 호스트에게 직접 받아 적는다. 전사 텍스트에서 읽지 않는다. |
| 검증 명령은 `hstack`이 대신 실행하면 된다. | 게이트는 `hstack` MCP 도구를 역할과 인자를 보지 않고 자동 승인한다 (코드: `scripts/pre-tool-gate.mjs:468`). 서버가 모델이 준 명령을 실행하면 승인과 서킷브레이커를 건너뛰는 통로가 된다. | 서버는 명령을 실행하지 않는다. 검증 명령은 지금처럼 호스트의 셸 도구로 실행한다. |
| Tier 3 판정은 `hstack:graph` 입학 권고를 따르면 된다. | `scripts/graph/admission.mjs`의 `recommendation`은 쓰기 노드를 독립 노드로 세지 않는다. 쓰기 전용 그래프는 항상 `single_session`이 나온다 (코드, 독립 검토가 실행으로 재확인). | Tier 3 판정은 `recommendation`이 아니라 `metrics`의 `width`, `f`, `d`, `estimatedMinutes`로 직접 계산한다. |
| 자연어 `ham`의 오탐을 0으로 만든다. | 부분 문자열, 코드, 경로, 호스트 알림은 규칙으로 0이 된다. 대상 명사나 음식 뜻의 `ham`은 규칙으로 완전히 가를 수 없다. | 열거된 다섯 부류는 구조로 막는다. 뜻의 모호성은 조사와 위치 규칙으로 줄이고, 남는 경우의 비용을 주입문 하나로 묶는다. |

### 0.2 하지 않는 것

- 세션 전체에 걸리는 고정 모드는 만들지 않는다. `ham-mode`는 감지된 사용자 메시지 한 턴에만 적용한다. 오탐의 피해 범위를 한 턴으로 묶기 위해서다.
- Tier 3의 실패 선행(RED) 증명은 이번 범위에 넣지 않는다. 그래프 엔진의 게이트는 통과 여부만 본다.
- 64개 이상의 대량 팬인은 다루지 않는다. 자동 기동은 쓰기 단위 16개까지다.
- 한글 `햄` 단독 낱말은 트리거로 받지 않는다. `햄모드`와 `햄 모드`만 받는다.
- 계획이 없는 턴의 `verify_completion`은 바꾸지 않는다. 그 경로에는 16,384자 절단이 그대로 남는다.

## 1. 전체 아키텍처

```
 사용자 프롬프트
      |
      v
 호스트 훅 (Claude: UserPromptSubmit / agy: PreInvocation, invocationNum 0)
      |
      v
 scripts/prompt-router.mjs
   1. isHostGeneratedPrompt?  --yes--> 주입 없음 (턴도 열지 않음)
   2. sessionRole == main?     --no---> 주입 없음
   3. detectHamTrigger(prompt) --none-> 기존 경로만 수행
      | explicit / natural
      v
   4. injectSteps 끝에 HAM 안내 (424 B / 519 B), 합계 4,096 B 상한
      |
      v
 모델 턴
   파일을 바꾸지 않는 요청 ------------------------------> Tier 0: 평소처럼 답한다. 형식 강제 없음.
      |
   파일을 바꾸는 요청: skills/ham-mode/SKILL.md 적용
      |
      v
   MCP ham_plan(action: plan, quark)          서버는 계산만 한다. 명령을 실행하지 않는다.
      scripts/ham/tier.mjs  decideTier(quark, 기계 관측)
      |
      +-- Tier 1: 수정 -> 고정 명령 줄 실행 -> verify_completion
      |
      +-- Tier 2: 테스트 작성 -> ham_plan(pin) -> 명령 줄 실행(실패) -> 구현
      |           -> 명령 줄 실행(통과) -> hstack-auditor(위험 임계) -> verify_completion
      |
      +-- Tier 3: graph compile -> claim/start/settle(작업자, 엔진 워크트리)
                  -> integrate 반복 -> ham_plan(converge) -> inject-repair 또는 정지
                  -> land -> hstack-auditor -> verify_completion

 셸 도구로 명령 줄을 실행할 때마다
   호스트 PreToolUse  -> scripts/pre-tool-gate.mjs   승인, 서킷브레이커, 역할 검사 (기존)
                         명령 줄이 고정 오라클과 완전히 같으면 측정 시작을 적는다
   호스트 PostToolUse -> scripts/post-tool-use.mjs   호스트가 준 성공과 실패를 적는다
                         <dataDir>/ham/runs/<conversationKey>.jsonl (추가 전용)

 scripts/mcp/server.mjs  verify_completion
   이 턴의 계획을 직접 찾는다. 있으면 영수증 방식으로만 판정한다.
   scripts/ham/receipt.mjs  트리 OID, 오라클 해시, 훅 기록 -> judgeReceipt
   결과 첫 줄: HSTACK-RECEIPT v1 <verdict> <digest>   (응답 2 KB 이하)
      |
      v
 호스트 Stop 훅 (scripts/stop.mjs, 변경 없음)
   변이 턴인데 통과한 verify_completion이 없으면 1회 되돌린다.
```

## 2. 기둥별 상세 명세

### 2.1 기둥 A: 트리거와 오탐 봉쇄

#### 2.1.1 입력과 출력

새 파일 `scripts/ham/detect.mjs`는 순수 함수 하나를 내보낸다. 파일시스템과 시간에 접근하지 않는다.

```js
// 반환: { mode: "explicit" | "natural" | "none", why: string }
export function detectHamTrigger(promptText)
```

입력은 훅이 받은 사용자 프롬프트 원문이다. Claude Code에서는 `prompt` 필드이고 `agy`에서는 `lastUserInput` 필드다. 도구 결과와 하위 에이전트 응답은 이 필드에 실리지 않는다.

Claude Code 2.1.332의 `-p` 실행에서 등록되지 않은 `/ham-mode 로그인 버그 고쳐`가 `prompt` 필드에 원문 그대로 도착했다 (실측). 따라서 라우터는 호스트의 스킬 확장 여부와 무관하게 명시 트리거를 잡는다.

#### 2.1.2 판정 순서

판정은 아래 순서로 진행하고 첫 번째로 맞는 규칙에서 끝난다.

| 순서 | 조건 | 결과 | 막는 것 |
| --- | --- | --- | --- |
| 1 | 문자열이 아니거나 빈 문자열이다. | `none/empty` | |
| 2 | 길이가 16,384 UTF-16 단위를 넘는다. | `none/oversize` | 붙여넣은 긴 문서 속 낱말 |
| 3 | `isHostGeneratedPrompt(raw)`가 참이다. | `none/host` | `<task-notification>`, `<system-reminder>`, 명령 에코 |
| 4 | NFKC 정규화와 개행 정규화를 적용한다. | 다음 단계 | 전각 문자 `ＨＡＭ` 변형 |
| 5 | `EXPLICIT`에 맞는다. | `explicit/slash` | |
| 6 | `OTHER_SLASH`에 맞는다. | `none/other-slash` | 다른 스킬 호출, 경로로 시작하는 프롬프트 |
| 7 | 본문을 정제한다. 정제한 본문이 `SPAM`에 맞는다. | `none/spam-context` | 스팸 분류 용어로 쓴 `ham` |
| 8 | 낱말 단위로 판정한다. | 2.1.4 참조 | |

16,384는 `scripts/host/claude-transcript.mjs:12`의 `TEXT_CHARS`와 같은 값이다. 그 길이를 넘는 프롬프트는 전사 판독기가 역할 표식을 확인하지 못하므로 라우터도 손대지 않는다.

```js
const EXPLICIT = /^\s*\/(?:hstack:)?ham-mode(?=$|\s)/i;
const OTHER_SLASH = /^\s*\/[A-Za-z]/;
const SPAM = /(?:^|[^A-Za-z])spam|스팸/i;
```

`EXPLICIT`은 프롬프트의 첫 토큰만 본다. `/ham-modex`는 뒤 경계 때문에 맞지 않는다. `/preflight ham으로 해`는 6번에서 끝난다.

#### 2.1.3 본문 정제

정제는 네 단계이고 모두 한 번 훑는 선형 주사다.

1. 펜스 블록 제거. 줄에서 앞 공백과 목록 기호를 건너뛴 자리에 백틱 세 개 이상 또는 물결 세 개 이상이 있으면 펜스가 열린다. 목록 기호는 `-`, `*`, `+`, `1.`, `1)` 형태다. 같은 문자가 같은 수 이상 있고 뒤에 다른 글자가 없는 줄에서 닫힌다. 닫히지 않은 펜스는 끝까지 버린다.
2. 인용줄 제거. `>`로 시작하는 줄을 버린다.
3. 인라인 코드 제거. 분석기의 `stripInlineCode`를 쓴다 (코드: `scripts/analyzer/stripper.mjs`). 이 함수는 길이가 같은 백틱 연속끼리 짝짓는다. 두 겹 백틱으로 싼 구간도 지운다.
4. 같은 줄 안의 따옴표 구간 제거. 큰따옴표, 작은따옴표, 둥근 따옴표로 둘러싼 구간을 공백 하나로 바꾼다. 영문자 바로 뒤의 작은따옴표는 줄임말로 보고 구간 시작으로 치지 않는다. 짝이 없는 따옴표는 그대로 남겨서 그 낱말이 낱말 판정에서 떨어지게 한다.

```js
const FENCE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
```

분석기의 `stripFencedCodeBlocks`는 쓰지 않는다. 그 함수는 닫히지 않은 펜스 안의 한글 줄을 남긴다 (코드). 언어 분석에는 맞는 동작이지만 트리거 판정에서는 오탐이 된다.

#### 2.1.4 낱말 판정

정제한 본문을 공백으로 나눈다. 낱말 하나가 아래 정규식 전체에 맞아야 후보가 된다. 부분 일치는 쓰지 않는다.

```js
const JOSA = "(?:모드로|모드|으로|로)";
const WORD = new RegExp(`^([(\\[{]*)(?:(ham)|(햄모드))(${JOSA})?(:?)([.,!?;)\\]}…]*)$`, "iu");
const MODE_NEXT = /^(?:mode[.,!?;:)\]}…]*$|모드)/i;
const NEG_AFTER_PREFIX = /^(?:안|말고|빼고|없이|금지|쓰지|하지|끄고|끄기|끄지|꺼|해제|그만|대신|아니)/;
const NEG_AFTER_EXACT = new Set(["off"]);
const NEG_BEFORE = new Set(["no", "not", "without", "don't", "dont", "never", "off", "disable", "stop"]);
const LEAD_BEFORE = new Set(["use", "using", "enable", "activate"]);
```

조사는 방식을 가리키는 것만 받는다. `ham을`, `ham이`, `ham은`은 후보가 아니다. 그런 낱말에서 `ham`은 작업의 대상이다.

전체 일치 방식이라 아래 부류는 규칙을 더하지 않아도 떨어진다.

| 부류 | 예 | 떨어지는 이유 |
| --- | --- | --- |
| 영단어 일부 | `hammer`, `chamber`, `GitHub`, `shame`, `wham` | 낱말 전체가 `ham`이 아니다. |
| 식별자 | `ham_mode`, `ham-mode`, `ham2`, `ham.mjs`, `ham::init` | 허용 꼬리가 조사, 쌍점 하나, 닫는 구두점뿐이다. |
| 경로와 URL | `/usr/local/ham`, `src/ham/index.mjs`, `https://example.com/ham` | 빗금이 낱말 안에 있다. |
| 주소와 기호 | `ham@example.com`, `#ham`, `$ham`, `ham=1`, `ham:8080` | 허용 문자 밖의 문자가 있다. |
| 마크업 | `<b>ham</b>으로` | 꺾쇠가 낱말 안에 있다. |

후보 낱말마다 아래 규칙을 순서대로 적용한다. 후보가 여러 개면 마지막 후보의 판정을 쓴다.

```
for 각 후보 w (왼쪽에서 오른쪽):
	prev  = 바로 앞 낱말(소문자), prev2 = 두 낱말 앞(소문자)
	next  = 바로 뒤 낱말
	withMode = MODE_NEXT(next)
	after = withMode ? 그다음 낱말 : next
	"햄" 다음 낱말이 "모드"로 시작하면 두 낱말을 "햄모드"로 합쳐 후보로 삼는다
	negAfter(x) = x 앞의 "모드로"나 "모드"를 뗀 나머지 r에 대해
	              NEG_AFTER_PREFIX(r) 또는 꼬리 구두점을 뗀 r이 NEG_AFTER_EXACT에 있다
	prev와 prev2는 둥근 아포스트로피(’ ‘)를 '로 바꾼 뒤 비교한다

	부정: negAfter(합친 "모드" 낱말) 또는 negAfter(next) 또는 negAfter(after) 또는 NEG_BEFORE(prev)
	      또는 (LEAD_BEFORE(prev) 그리고 NEG_BEFORE(prev2))
	      -> 판정 = none/negated, 다음 후보로

	조사형: 조사가 붙었거나 "햄모드"다          -> 판정 = natural/josa
	모드형: withMode                              -> 판정 = natural/mode
	맨 낱말: 조사도 mode도 없다
		본문 전체가 이 낱말 하나다                          -> natural/bare
		첫 낱말이고 쌍점이나 쉼표가 붙었거나 괄호로 열렸다  -> natural/bare
		마지막 낱말이고 본문에 한글 음절이 있다             -> natural/bare
		LEAD_BEFORE(prev)                                   -> natural/bare
		그 밖                                                -> 건너뛴다
마지막 판정이 없으면 none/no-token
```

영어 `mode`는 낱말 전체가 `mode`일 때만 받는다. `ham modem`은 맞지 않는다.

후보 뒤 낱말이 `안`으로 시작하면 예외 없이 부정이다. 붙여 쓴 `안`은 철자로 명사와 가를 수 없다(`안감`, `안주`, `안건`). 동사형 목록과 명사 예외 목록을 차례로 시도했고 감사에서 두 번 다 뚫렸다. 그래서 `ham으로 안전하게 고쳐`와 `ham 모드 안에서`도 꺼진다. 꺼지는 쪽의 미탐이고, `/ham-mode`는 이때도 동작한다. 이 규칙과 `모드말고`, `don’t`의 처리는 1단계 구현 감사에서 더했다.

맨 낱말을 문장 처음과 끝으로 묶은 이유가 있다. 문장 가운데의 `ham`은 `ham 데이터셋 정리해`처럼 다른 명사를 꾸미는 경우가 많다.

#### 2.1.5 실측 결과

버리는 프로토타입으로 위 규칙을 실행했다. 코퍼스는 106건이고 정탐 대상 28건, 오탐 대상 78건이다. 불일치는 0건이었다 (실측). 최악 입력 16종의 최대 소요 시간은 2.73 ms였다 (실측, 7회 가운데 최솟값).

이 숫자가 말하는 범위는 좁다. 규칙을 다듬으면서 코퍼스를 함께 늘렸으므로, 0건은 규칙이 이 코퍼스와 맞는다는 뜻이다. 실제 입력 전체에서 0건이라는 뜻은 아니다. 2.1.4의 표에 있는 다섯 부류만 규칙의 구조로 0이 보장된다.

첫 판의 규칙은 독립 검토에서 뚫렸다. `ham 모드 해제`, `turn off ham mode`, `ham 대신 직접 고쳐`가 모드를 켰다. 두 겹 백틱 구간과 목록 안 펜스도 통과했다. `spam과 ham을 분류하는 코드 고쳐`도 켰다 (실측으로 재현). 2판은 조사를 방식 조사로 좁히고 맨 낱말을 처음과 끝으로 묶었다. 위 입력은 모두 106건 안에 있다.

정규식 경계 방식은 버렸다. 첫 프로토타입은 뒤돌아보기 경계와 경로 제거 정규식을 썼고, 공백 없는 16,000자 입력에서 335 ms가 걸렸다 (실측). 원인은 경로 제거 정규식의 되짚기였다.

#### 2.1.6 라우터 결합

`scripts/prompt-router.mjs`의 `handlePreInvocation`에는 지금 주입 배열을 반환하는 곳이 다섯 군데다 (코드: 154, 159, 163, 173, 197행). 이 다섯 곳을 모두 `return finish()`로 바꾼다. `finish`는 `ham` 안내를 배열 끝에 더하고 합계 상한을 적용한다.

```js
const finish = () => {
	const hamMode = resolveHamMode(dataDir, governanceConfig);        // "auto" | "explicit" | "off"
	const ham = opensTurn && sessionRole === "main" && hamMode !== "off"
		? detectHamTrigger(rawPrompt) : { mode: "none" };
	if (ham.mode === "explicit" || (ham.mode === "natural" && hamMode === "auto")) {
		appendAuditRecord({ event: "autonomy_event", kind: "ham_route", trigger: ham.mode, why: ham.why, ... }, dataDir);
		injectSteps.push(hamStep(ham.mode));
	}
	const capped = capInjectSteps(injectSteps, INJECT_TURN_BUDGET_BYTES);
	return capped.length > 0 ? { injectSteps: capped } : {};
};
```

- `ham` 안내는 항상 배열의 마지막이다. 순서는 한국어 사고 재고정, 자율 사전검토 안내, `ham` 안내가 된다. 사전검토 평가는 지금 자리에 그대로 있다.
- `ham` 판정은 자율 모드 설정과 따로 돈다. `autonomyMode`가 `off`여도 `/ham-mode`는 동작한다.
- `opensTurn`은 이미 있는 변수다. 호스트가 만든 프롬프트는 턴을 열지 않는다 (코드: `prompt-router.mjs:89`).
- `agy`에서는 `invocationNum > 0`이면 함수가 앞에서 반환한다 (코드: `prompt-router.mjs:75`). 한 턴의 두 번째 모델 호출에는 주입하지 않는다.
- 턴당 한 번 주입은 위 두 조건이 보장한다. `claimAutonomyTurnFlag`는 쓰지 않는다. 그 함수의 턴 키는 직전 턴의 시작 인덱스로 만들어져서 합성 전사에서 연속 두 턴이 같은 키를 받았다 (독립 검토의 실측, 6절 12번).
- 설정 키는 `config.json`의 `hamMode`이고 환경 변수 `HSTACK_HAM_MODE`가 우선한다. 기본값은 `auto`다. `explicit`은 `/ham-mode`만 받는다.

#### 2.1.7 주입 포맷

라우터는 호스트를 모른 채 같은 구조를 반환한다. 호스트별 변환은 지금 있는 `formatHookResponse`가 맡는다.

| 항목 | Claude Code | `agy` |
| --- | --- | --- |
| 훅 이벤트 | `UserPromptSubmit` | `PreInvocation` |
| 라우터 반환 | `{ injectSteps: [{ systemMessage: { systemMessage: TEXT } }] }` | 같다 |
| 호스트에 나가는 JSON | `{ "hookSpecificOutput": { "hookEventName": "UserPromptSubmit", "additionalContext": TEXT } }` | 라우터 반환 그대로 |
| 여러 주입의 결합 | 개행으로 이어 한 문자열로 만든다 (코드: `hook-response.mjs:33`). | 배열 원소를 그대로 둔다. |
| 호스트 상한 | 10,000자. 넘으면 파일로 빠지고 앞 2,000자만 전달된다 (문서). | 내장 문서에 상한이 없다 (미확인). |
| `hstack` 상한 | 주입 하나 1,200 B, 한 턴 합계 4,096 B | 같다 |
| 사용자 표시 | 없음 | `metadata.user_markdown`에 한 줄을 넣는다 (자연어 감지일 때만). |
| 훅 시간 제한 | 5초 (`.claude-plugin/hooks.json`). 초과하면 출력이 버려진다 (문서). | 5초 (`hooks.json`). 호스트 기본값은 30초다 (내장 문서). |

주입문은 두 가지다. 바이트 수는 UTF-8 기준 실측값이다.

```
[명시 호출, 424 B]
[hstack:ham] 이 사용자 메시지 한 턴에만 적용한다. 파일을 바꾸지 않는 질의·탐색·설계 토론이면 이 안내를 무시하고 평소처럼 답한다. 파일을 바꾸는 작업이면 `ham-mode` 스킬을 불러 그 절차대로 작업을 나누고 티어를 정한 뒤 되묻지 않고 실행한다. 사전검토의 재설계 권고와 서킷브레이커 제동은 이 안내보다 우선한다.

[자연어 감지, 519 B] 위 문장 뒤에 붙인다.
 사용자 문장의 ham이 실행 방식을 가리키지 않으면 이 안내를 무시한다.
```

토큰 수는 계약으로 삼지 않는다. 토큰 수는 모델의 토크나이저에 따라 달라지고 훅에서 잴 수 없다. 계약은 바이트이고 테스트는 `Buffer.byteLength`로 단언한다.

`capInjectSteps`는 주입을 우선순위대로 담고 합계가 4,096 B를 넘으면 뒤에서부터 버린다. 지금 세 주입문의 합은 1,601 B다 (실측: 524 + 558 + 519). 버린 주입은 `inject_dropped` 감사 기록을 남긴다.

### 2.2 기둥 B: 쿼크 분해, 실행 논증, 티어 판정

#### 2.2.1 원칙

모델은 관측할 수 있는 사실만 낸다. 티어는 모델이 선언하지 않고 `scripts/ham/tier.mjs`가 계산한다. 모델이 낸 사실은 완료 시점에 실제 변경과 대조된다.

쿼크는 생각 속에 쓰지 않는다. `rules/AGENTS.md`는 내부 추론을 6문장 안으로 묶고 목록과 코드 조각을 금지한다. 쿼크 구조체를 추론에 풀면 그 규칙을 어긴다. 그래서 쿼크는 `ham_plan` 도구의 인자로만 쓴다.

서버는 계산과 git 읽기만 한다. 모델이 준 명령은 어디서도 서버가 실행하지 않는다.

#### 2.2.2 쿼크 스키마

`ham_plan`의 `quark` 인자다. 직렬화 크기는 16,384 B 이하다.

```json
{
	"type": "object",
	"additionalProperties": false,
	"required": ["goal", "units"],
	"properties": {
		"goal": { "type": "string", "maxLength": 240 },
		"constraints": { "type": "array", "maxItems": 8, "items": { "type": "string", "maxLength": 160 } },
		"assumptions": {
			"type": "array", "maxItems": 5,
			"items": {
				"type": "object", "additionalProperties": false, "required": ["claim", "falsifier"],
				"properties": {
					"claim": { "type": "string", "maxLength": 160 },
					"falsifier": { "type": "string", "maxLength": 160 }
				}
			}
		},
		"units": {
			"type": "array", "maxItems": 16,
			"items": {
				"type": "object", "additionalProperties": false, "required": ["id", "writeScope"],
				"properties": {
					"id": { "type": "string", "pattern": "^[a-z][a-z0-9-]{0,31}$" },
					"writeScope": { "type": "array", "minItems": 1, "items": { "type": "string" } },
					"readScope": { "type": "array", "items": { "type": "string" } },
					"dependsOn": { "type": "array", "items": { "type": "string" } },
					"gateArgv": { "type": "array", "minItems": 1, "items": { "type": "string" } },
					"oracleScope": { "type": "array", "minItems": 1, "items": { "type": "string" } },
					"expect": { "enum": ["red", "green"], "default": "red" },
					"timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 600000 },
					"estimatedMinutes": { "type": "integer", "minimum": 1 },
					"prompt": { "type": "string", "maxLength": 1200 }
				}
			}
		},
		"signals": {
			"type": "object", "additionalProperties": false,
			"properties": {
				"publicApi": { "type": "boolean" },
				"stateMachine": { "type": "boolean" },
				"schema": { "type": "boolean" }
			}
		}
	}
}
```

| 요구서의 원자 | 스키마 필드 |
| --- | --- |
| 목표 | `goal` |
| 명시적 제약 | `constraints` |
| 숨은 전제와 반증 대상 | `assumptions[].claim`, `assumptions[].falsifier` |
| 예상 쓰기 범위 | `units[].writeScope` |
| 의존성 DAG | `units[].dependsOn` |
| 검증 오라클 | `units[].gateArgv`, `units[].oracleScope`, `units[].expect` |

스키마가 스스로 표현하지 못하는 규칙은 넷이다.

1. `gateArgv`가 있으면 `oracleScope`도 있어야 한다. 범위가 비면 오라클 해시가 트리 전체를 덮는다.
2. `oracleScope`는 같은 계획의 어떤 `writeScope`와도 겹치면 안 된다. 겹침 판정은 `covers`를 쓴다 (코드: `admission.mjs`).
3. 경로는 `pathSet` 규칙을 따른다. 저장소 상대 리터럴 경로이고 `..`과 역빗금을 받지 않는다.
4. `units`에는 쓰기 단위만 넣는다. 읽기와 조사는 단위가 아니다. `units`가 빈 배열이면 Tier 0이다.

`units`의 필드 이름은 그래프 명세의 노드 필드와 같다 (코드: `admission.mjs`의 `normalizeNode`). Tier 3에서는 `toGraphSpec`이 `units`를 `kind: "write"` 노드로 옮긴다. 옮기면서 두 가지를 채운다.

- `prompt`가 빈 단위에는 `goal`, 단위의 `id`, `writeScope`, `gateArgv`로 만든 기본 지시문을 넣는다. 엔진은 빈 `prompt`를 `ERR_GRAPH_SCHEMA`로 거절한다 (코드: `admission.mjs`, 독립 검토가 실행으로 확인).
- `limits.maxAttempts`를 단위 수의 네 배로 적는다. 엔진의 기본값은 `Number.MAX_SAFE_INTEGER`다 (코드: `state-machine.mjs:133`).

#### 2.2.3 티어 판정표

`decideTier(quark, observed)`는 순수 함수다. `observed`는 서버가 직접 잰 값이고 모델이 주지 않는다.

| `observed` 필드 | 재는 방법 |
| --- | --- |
| `scopeIsFile[path]` | `stat`으로 디렉터리인지 본다. 없는 경로는 파일로 본다. |
| `sensitive` | `writeScope`가 `DEFAULT_SENSITIVE_PATTERNS`와 맞는지 본다. |
| `dirtyOverlap` | `git status --porcelain`의 경로와 `writeScope`와 `readScope`의 합집합을 `covers`로 맞춰 본다. |
| `missingGate` | `gateArgv`가 없는 단위의 `id` 목록 |
| `writeOverlap` | `writeScope`가 `covers`로 서로 겹치는 단위 쌍 |
| `metrics` | `compileGraph(toGraphSpec(quark))`의 `metrics`. 실패하면 오류 코드를 담는다. |
| `host.spawn` | `getHostCapabilities(host).spawn` |
| `localFs` | `assertLocalFs` 결과 |
| `gitRepo` | 저장소 루트를 찾았는지 여부 |

판정은 위에서 아래로 보고 첫 번째로 맞는 행에서 끝난다.

| 순서 | 조건 | 티어 | 실행 방식 |
| --- | --- | --- | --- |
| 1 | `units.length == 0` | 0 | 평소처럼 답한다. 영수증과 감사가 없다. |
| 2 | 아래 열한 조건이 모두 참이다. | 3 | `hstack:graph` 자동 기동, 엔진 워크트리, 감사 |
| 3 | `units.length >= 2` 또는 `writeScope` 경로가 둘 이상이다 또는 `scopeIsFile`이 거짓인 경로가 있다 또는 `signals` 가운데 참이 있다 또는 `sensitive` | 2 | 테스트 선행, 순차 수정, 위험 임계에서 감사 |
| 4 | 그 밖 | 1 | 직접 수정, 오라클 하나로 확인 |

2번 행의 조건은 이렇다.

1. `units.length >= 2`
2. `metrics.width >= 2`
3. `metrics.f >= 0.65`
4. `metrics.d < 1.2`
5. `metrics.estimatedMinutes >= 15`
6. `missingGate`가 비었다.
7. `writeOverlap`이 비었다.
8. `dirtyOverlap`이 비었다.
9. `host.spawn`
10. `localFs`
11. `gitRepo`

임계값 출처는 이렇다. `f`, `d`, `estimatedMinutes`는 엔진 기본값이다 (코드: `admission.mjs`의 `minParallelFraction`, `maxEdgeDensity`, `minEstimatedMinutes`). 독립 단위 2개는 요구서의 기준이다. 이 값들이 최적인지는 재지 않았다. `ham_plan`은 판정 입력을 감사 기록에 남기므로 나중에 보정할 수 있다.

7번 조건은 `f`만으로는 부족해서 넣었다. 같은 파일을 쓰는 두 단위가 든 4단위 그래프가 `f = 0.833`으로 통과했다 (독립 검토의 실측).

`estimatedMinutes`의 엔진 기본값은 1이다 (코드: `admission.mjs`). 모델이 적지 않으면 5번 조건을 넘지 못한다. 이 값은 자기 보고이고 서버가 확인할 방법이 없다.

#### 2.2.4 반증 조건

각 티어 판정은 완료 시점에 아래 관측으로 뒤집힌다. 서버가 계획 시점의 트리와 완료 시점의 트리를 비교해 계산한다.

| 판정 | 반증 관측 | 서버의 처리 |
| --- | --- | --- |
| Tier 0 | 턴 안에 파일 변경이 생겼다. | Stop 훅의 기존 게이트가 걸린다. |
| Tier 1 | 바뀐 코드 파일이 둘 이상이다 (오라클 범위 제외). | `tier.observed = 2`로 기록하고 `PASS_WITH_WARNING`을 낸다. 위험 분류기가 감사를 요구하면 그대로 따른다. |
| Tier 1, 2 | 바뀐 경로가 `writeScope`와 `oracleScope` 밖에 있다. | `SCOPE_DRIFT`로 반려한다. 모델은 변경을 되돌리거나 계획을 다시 낸다. |
| Tier 2 | `expect: "red"`인 오라클이 고정 뒤에 한 번도 실패하지 않았다. | `NO_RED`로 반려한다. 그 테스트는 변경을 증명하지 못한다. |
| Tier 2 | `expect: "green"`인 오라클이 첫 쓰기 전에 통과한 기록이 없다. | `NO_BASELINE`으로 반려한다. |
| Tier 3 | `graph compile`이 조건에 못 미친다. | 엔진 판정이 이긴다. 다시 나누거나 Tier 2로 내려간다. |

위험 분류기는 지금 있는 것을 쓴다. 코드 파일 4개 이상, 변경 150줄 이상, 민감 경로에서 `ESCALATE_AUDIT_REQUIRED`가 나온다 (코드: `scripts/governance/constants.mjs`의 `DEFAULT_RISK_THRESHOLDS`).

#### 2.2.5 `ham_plan` 도구

MCP 서버 `gate`에 도구 하나를 더한다. 동작은 `action`으로 가른다. `manage_handoff`와 같은 방식이다.

```json
{
	"name": "ham_plan",
	"inputSchema": {
		"type": "object", "additionalProperties": false, "required": ["action"],
		"properties": {
			"action": { "enum": ["plan", "pin", "converge"] },
			"quark": { "$ref": "#/quark" },
			"unit": { "type": "string" },
			"run_id": { "type": "string" }
		}
	}
}
```

| `action` | 입력 | 하는 일 | 턴당 상한 |
| --- | --- | --- | --- |
| `plan` | `quark` | 스키마 검증, 기계 관측, 티어 계산, 계획 시점의 `HEAD`와 트리 OID 기록, 오라클마다 고정 명령 줄 생성. Tier 1이면 오라클 해시도 고정한다. Tier 3이면 그래프 명세 파일을 쓴다. | 3회 |
| `pin` | `unit` (없으면 전부) | 오라클 범위의 해시를 지금 트리에서 계산해 고정한다. 훅 기록에 `pin` 줄을 더한다. | 단위당 2회 |
| `converge` | `run_id` | 그래프 Run 상태를 읽어 수리 라운드를 열지 정한다 (2.3.2). | 4회 |

계획은 턴에 하나다. 경로는 `<dataDir>/ham/plans/<conversationKey>/<turnStartStepIndex>.json`이다. `turnStartStepIndex`는 서버가 원장에서 읽는 값이다 (코드: `server.mjs`의 `ledger.turnStartStepIndex`). 모델은 계획 ID를 넘기지 않는다. 서버가 세션과 턴으로 계획을 찾는다.

다시 고정할 때의 규칙은 둘이다.

1. 단위를 다시 고정하면 그 단위의 실행 기록을 버린다. `expect: "red"`인 단위는 실패를 다시 보여야 한다.
2. `expect: "green"`인 단위는 턴에 쓰기가 생긴 뒤에는 다시 고정할 수 없다. `ERR_HAM_REPIN_AFTER_WRITE`를 돌려준다.

응답은 2 KB 이하다. 첫 줄은 고정 문법이고 나머지는 한국어 요약이다.

```
HAM-PLAN v1 tier=2 plan=hp_3f9c2a1b7d4e5f60 budget=1/3
- 근거: 쓰기 단위 1, 경로 2, signals.stateMachine
- 뒤집는 관측: 선언 범위 밖 변경, 고정 뒤 실패 없는 red 오라클
- 오라클 tier: node --test test/ham-tier.test.mjs
- 다음: 테스트를 쓰고 pin을 부른 뒤 위 명령 줄을 그대로 실행한다.
```

고정 명령 줄은 `gateArgv`를 한 줄로 직렬화한 것이다. 인자가 `^[A-Za-z0-9_@%+=:,./-]+$`에 맞으면 그대로 쓴다. 맞지 않으면 작은따옴표로 감싸고 안의 작은따옴표는 `'\''`로 바꾼다. 인자는 공백 하나로 잇는다.

턴당 상한을 넘으면 `ERR_HAM_BUDGET`과 함께 마지막 계획의 티어를 돌려준다. 세션 정보는 `verify_completion`과 같이 `_hstackContext`로 받는다 (코드: `hook-response.mjs:9`). 감사관과 검토관 역할의 세션에서는 `PreToolUse` 게이트가 `ham_plan`을 거부한다.

#### 2.2.6 비용 상한

| 항목 | 상한 | 집행 위치 |
| --- | --- | --- |
| 주입문 | 1,200 B | `test/ham-router.test.mjs` |
| 스킬 본문 | 6,000 B | `test/ham-skill.test.mjs` |
| 쿼크 | 16,384 B, 단위 16개 | `ham_plan` 스키마 검증 |
| `ham_plan` 응답 | 2,048 B | `test/ham-plan.test.mjs` |
| 계획 재시도 | 턴당 3회 | 계획 파일의 카운터 |
| 내부 추론 | 6문장 | `rules/AGENTS.md` (기존) |

티어별로 드는 추가 호출은 이렇다.

| 티어 | `ham_plan` | `verify_completion` | 하위 에이전트 |
| --- | --- | --- | --- |
| 0 | 0 | 0 | 0 |
| 1 | 1 | 1 | 0 |
| 2 | 2 | 1 | 감사관 0~1 |
| 3 | 1~3과 `converge` 최대 4 | 1 | 작업자와 수리 작업자, 감사관 1 |

`verify_completion` 1회와 검증 명령 실행은 `ham-mode` 없이도 변이 턴에 필요하다. Tier 1이 더 내는 비용은 주입문, 스킬 본문, 작은 `ham_plan` 호출 한 번이다.

조기 종료 조건은 둘이다.

1. 파일을 바꾸지 않는 요청이면 주입문 단계에서 끝난다. 스킬을 부르지 않는다.
2. 문서와 자산만 바꾸는 작업이면 `ham_plan`을 부르지 않는다. 기존 게이트가 그 경로를 검증에서 면제한다 (코드: `isExemptDocOrAssetPath`).

단순한 코드 수정은 최소 쿼크로 `ham_plan`을 한 번 부른다. 단위 하나에 `writeScope` 파일 하나, `gateArgv`, `oracleScope`만 적는다. 실패 선행과 감사와 고정 호출이 없다.

#### 2.2.7 스킬 본문 초안

`skills/ham-mode/SKILL.md`의 전문이다. 이 본문이 모델이 따르는 사고 절차다.

```markdown
---
name: ham-mode
description: 프롬프트 한 마디로 작업을 나누고 실행 방식을 정해 되묻지 않고 끝까지 수행할 때 쓰는 절차입니다. `/ham-mode` 호출과 `ham으로 해` 같은 자연어 지정에 대응합니다.
---

# ham-mode

이 절차는 이 사용자 메시지 한 턴에만 적용한다. 인자 없이 불렸으면 대화에 남은 직전 요청에 적용한다.

## 먼저 가른다

파일을 바꾸지 않는 요청이면 여기서 멈추고 평소처럼 답한다. 어떤 출력 형식도 붙이지 않는다. 문서와 자산만 바꾸는 작업이면 `ham_plan` 없이 고친다.

## 쿼크 여섯 개

생각은 두세 문단으로 방향만 정한다. 아래 여섯 가지는 생각 속에 늘어놓지 말고 `ham_plan`의 `quark` 인자에 바로 적는다.

1. `goal`: 끝났을 때 참이어야 하는 한 문장.
2. `constraints`: 사용자가 말한 깨면 안 되는 것.
3. `assumptions`: 틀리면 계획이 무너지는 전제와 그것을 뒤집을 확인 방법.
4. `units[].writeScope`: 바꿀 경로. 읽기만 하는 일은 단위가 아니다.
5. `units[].dependsOn`: 먼저 끝나야 하는 단위.
6. `units[].gateArgv`와 `oracleScope`: 통과하면 그 단위가 끝난 것으로 볼 명령과 그 명령이 읽는 테스트 경로. 새 동작이면 `expect`는 `red`, 동작을 보존하는 정리면 `green`.

단위가 둘 이상이면 단위마다 `estimatedMinutes`를 적는다. 고칠 파일이 하나뿐이면 1번, 4번, 6번만 적는다.

티어는 스스로 정하지 않는다. `ham_plan`이 돌려준 티어를 따른다.

## 오라클 실행

`ham_plan`이 돌려준 명령 줄을 셸 도구로 그대로 실행한다. 파이프, `cd`, 환경 변수, 백그라운드 실행을 붙이면 측정으로 치지 않는다.

## 티어별 실행

- 1: 고치고 명령 줄을 실행한 뒤 `verify_completion`을 부른다.
- 2: `assumptions`를 먼저 확인한다. `green` 단위가 있으면 어떤 파일도 쓰기 전에 `pin`에 그 단위를 지정해 고정하고, 명령 줄을 실행해 통과를 본다. 그다음 `red` 단위마다 테스트를 쓰고 그 단위를 `pin`으로 고정한 뒤 명령 줄을 실행해 실패를 본다. 구현하고 모든 명령 줄을 다시 실행한다. 감사가 필요하다는 판정이 나오면 `hstack-auditor`를 부른다.
- 3: 사용자에게 묻지 않고 `graph` 스킬의 v2 쓰기 절차를 따른다. 명세는 `ham_plan`이 준 파일을 쓴다. 작업자의 작업 디렉터리는 엔진이 준 `worktreePath`다. `integrate`가 `idle`을 내면 `ham_plan`의 `converge`를 부르고 그 결정을 따른다. 착륙은 `land --allow dirty-nonoverlap`으로 한다. 엔진 출력은 `error.code`만 읽고 생각 속에서 요약하지 않는다.

## 멈추는 조건

- 사전검토가 재설계를 권고했다. 사용자 표결 없이 고치지 않는다.
- `converge`가 `stop`을 냈다. 고치기를 멈추고 남은 실패와 보존된 참조를 보고한다.
- `ham_plan`이 `ERR_HAM_BUDGET`을 냈다. 마지막 티어로 진행한다.

최종 응답은 한국어 문장으로 쓴다. 도구 결과의 영수증 줄을 옮겨 적지 않는다.
```

### 2.3 기둥 C: 그래프 결합과 영수증

#### 2.3.1 Tier 3 상태 전이

상태는 그래프 엔진의 WAL과 계획 파일에서 읽어 낸다. 호스트 모델이 엔진 명령을 부르고 엔진은 작업자를 스스로 띄우지 않는다 (코드: `skills/graph/SKILL.md`).

| 상태 | 관측 | 다음 상태 | 호스트가 하는 일 |
| --- | --- | --- | --- |
| `PLANNED` | `ham_plan`이 `tier=3`과 `graphSpecPath`를 냈다. | `COMPILED` | `graph init`, `graph compile --spec` |
| `PLANNED` | `compile`이 `ERR_GRAPH_*`를 냈다. | `PLANNED` 또는 Tier 2 | 계획 상한 안에서 다시 나눈다. 새 Run ID는 `<base>-p<k>`다. |
| `COMPILED` | `ready`가 노드를 냈다. | `DISPATCHING` | `claim`, 작업자 호출, `start`, `settle` |
| `DISPATCHING` | 모든 필수 노드가 `sealed`거나 보류다. | `INTEGRATING` | `integrate`를 `idle`까지 반복한다. |
| `INTEGRATING` | `accepted` 또는 `bisecting` | `INTEGRATING` | 다른 `opId`로 다시 부른다. |
| `INTEGRATING` | `idle`이고 Run 상태가 `completed`다. | `LANDING` | `graph land --allow dirty-nonoverlap` |
| `INTEGRATING` | `idle`이고 Run 상태가 `completed`가 아니다. | `CONVERGING` | `ham_plan(converge)` |
| `INTEGRATING` | `baseline_red`, `ERR_IO_UNCERTAIN`, `ERR_JOURNAL_CORRUPT`, `ERR_LOCK_RECOVERY_REQUIRED` | `STOPPED` | 고치지 않고 보고한다. |
| `CONVERGING` | 결정이 `repair`다. | `DISPATCHING` | 지목된 단위마다 `inject-repair` |
| `CONVERGING` | 결정이 `stop`이다. | `PRESERVED` | `land`를 부르지 않는다. `refs/hstack/runs/<runId>/accepted`를 보고한다. |
| `LANDING` | 성공 | `SEALED` | 감사, `verify_completion` |
| `LANDING` | `ERR_LAND_DIRTY`, `ERR_LAND_PRECONDITION`, `ERR_LAND_CONFLICT` | `LANDING` | `--mode branch`로 한 번 다시 시도한다. 또 실패하면 `STOPPED`. |

`land`는 Run 상태가 `completed`일 때만 부른다. 엔진은 그 밖의 상태를 `ERR_LAND_PRECONDITION`으로 거절한다 (코드: `land.mjs:104`). 쿼크 단위는 모두 필수 노드이므로 실패가 남은 Run은 `held`이고 `--allow partial`로도 착륙하지 못한다.

`--allow dirty-nonoverlap`을 기본으로 넘기는 이유가 있다. 이 플래그가 없으면 엔진은 바뀐 경로와 겹치지 않는 미추적 파일 하나에도 `ERR_LAND_DIRTY`를 낸다 (코드: `land.mjs:44`). 겹치는 변경은 플래그가 있어도 거절된다.

저장소 설정 변조는 `integrate`에서 `held_integration`으로 나타난다. 이 상태는 2.3.2의 규칙에 따라 `stop`이 된다.

작업자는 엔진이 준 `worktreePath`를 작업 디렉터리로 받는다. Claude의 `isolation: worktree`와 `agy`의 작업공간 분리는 쓰지 않는다 (코드: `skills/graph/references/v2-write.md`).

착륙 규칙은 셋이다.

1. 기본은 `ff-only`다. 로컬 브랜치만 앞으로 옮기고 원격에는 아무것도 보내지 않는다.
2. 현재 브랜치가 원격 기본 브랜치이거나 `main`이나 `master`면 `--mode branch --branch hstack/<runId>`를 쓴다. 작업 트리는 바뀌지 않는다 (코드: `land.mjs:122`).
3. 착륙 전 `HEAD`를 영수증의 `base.head`에 남긴다. 최종 보고에 되돌리는 명령을 적는다.

#### 2.3.2 수렴 조건

`ham_plan(converge)`는 서버가 Run 상태를 직접 읽어 판정한다. 모델이 실패 목록을 보고하지 않는다. `graph status`는 상태 전체를 돌려주고, 물리 노드는 `logicalId`로 쿼크 단위에 묶인다 (코드: `patch.mjs:100`). 논리 단위마다 `superseded_by_repair`가 아닌 노드는 하나다.

```
live      = superseded_by_repair가 아닌 노드
V(k)      = live 가운데 필수이고 accepted가 아닌 노드의 수
repairable = live 가운데 상태가 failed_logic 또는 held_conflict이고 repairDepth < 2인 노드
terminal  = live 가운데 상태가 held_integration, held_blocked, held_infra, held_flaky인 노드
```

`V`는 보류된 하류까지 센다. 상류를 고쳐서 하류의 실패가 드러나는 경우에도 `V`는 줄어든다. 실패한 노드만 세면 그런 진척이 정체로 보인다.

수리 대상이 두 상태뿐인 이유가 있다. 엔진의 `inject-repair`는 `failed_logic`과 `held_conflict`만 받는다 (코드: `patch.mjs:90`). `held_infra`는 재시도 예산을 다 쓴 뒤의 종착 상태다 (코드: `state-machine.mjs:316`).

```js
// scripts/ham/converge.mjs, 순수 함수
export function decideRound(rounds, limits = { maxRounds: 3 }) {
	const k = rounds.length - 1;                    // 방금 끝난 라운드
	const cur = rounds[k];
	if (cur.runStatus === "completed") return { decision: "land" };
	if (cur.terminal.length > 0) return { decision: "stop", reason: "terminal_state" };
	if (k >= limits.maxRounds) return { decision: "stop", reason: "max_rounds" };
	if (k >= 1 && cur.v >= rounds[k - 1].v) return { decision: "stop", reason: "not_decreasing" };
	const targets = cur.repairable.filter(n => !isStuck(n, rounds));
	if (targets.length === 0) return { decision: "stop", reason: "stuck" };
	return { decision: "repair", units: targets.map(n => n.logicalId) };
}
```

- 수리 라운드는 `V`가 엄격히 줄었을 때만 연다. `V`는 0 이상의 정수이므로 라운드 수는 처음 `V`를 넘지 못한다.
- `maxRounds`는 3이다. 엔진의 `maxInfraRetries` 기본값과 같은 크기로 잡은 초기값이다.
- 라운드 이력은 계획 파일의 `rounds[]`에 쌓는다. Run 상태에는 이력이 없다.
- `isStuck`은 같은 단위가 연속 두 라운드에서 같은 실패 지문을 냈는지 본다. 지문은 보류 사유 코드, 게이트의 `exitCode`, `signal`, `timedOut`, 충돌 경로 집합이다. 출력 해시는 넣지 않는다. 같은 실패를 내는 `node --test`를 두 번 돌리면 `stdoutDigest`가 달라진다 (독립 검토의 실측).
- 엔진은 수리 깊이를 2로 막는다 (코드: `patch.mjs:94`, `ERR_REPAIR_DEPTH`). 모델이 `converge`의 결정을 무시하고 `inject-repair`를 불러도 한 단위는 세 번째 수리에서 거절된다.
- Run 전체의 시도 수는 `limits.maxAttempts`가 막는다. `toGraphSpec`이 단위 수의 네 배로 적는다. 엔진은 이 값에 닿으면 새 시도를 내주지 않는다 (코드: `state-machine.mjs:166`).

`stop`이 나오면 사용자의 작업 트리는 바뀌지 않은 상태다. 통합된 부분은 `refs/hstack/runs/<runId>/accepted`에 남는다. 보고에는 실패 단위, 실패 영수증 경로, 그 참조를 적는다.

#### 2.3.3 측정은 훅이 한다

검증 명령은 모델이 호스트의 셸 도구로 실행한다. 승인, 서킷브레이커, 역할 검사는 지금 그대로 걸린다. 훅은 그 실행의 시작과 끝을 추가 전용 파일에 적는다.

기록 파일은 `<dataDir>/ham/runs/<conversationKey>.jsonl`이다. 한 줄이 사건 하나이고 줄 순서가 시간 순서다. 훅은 `O_APPEND`로 한 줄을 한 번에 쓴다. 한 줄은 4,096 B를 넘지 않는다.

| 줄의 `kind` | 쓰는 곳 | 조건 |
| --- | --- | --- |
| `pin` | `ham_plan(pin)`과 Tier 1의 `ham_plan(plan)` | 오라클 해시를 고정했다. |
| `oracle_start` | `PreToolUse` (`scripts/pre-tool-gate.mjs`) | 셸 도구의 명령 줄이 이 턴 계획의 고정 명령 줄과 문자열이 완전히 같다. 작업 디렉터리가 저장소 루트다. 전경 실행이다. |
| `oracle_end` | `PostToolUse` (`scripts/post-tool-use.mjs`) | 짝이 되는 `oracle_start`가 열려 있다. `ok`에 호스트가 준 성공과 실패를 적는다. |
| `write` | `PreToolUse` | 쓰기 도구가 문서와 자산이 아닌 경로를 고친다. 또는 읽기 전용이 아니고 오라클도 아닌 셸 명령이 실행된다. |

성공과 실패의 구분은 호스트가 주는 구조화된 신호에서 온다. Claude Code는 실패한 셸 실행을 `PostToolUseFailure`로 보낸다 (코드: `test/host-transport.test.mjs:414`가 이 형태를 쓴다). `agy`는 `PostToolUse` 입력에 `error` 필드를 넣는다 (내장 문서). 훅은 출력 본문을 읽지 않는다. 정수 종료 코드는 호스트가 따로 필드로 줄 때만 적는다. 오류 문자열에서 숫자를 뽑지 않는다.

명령 줄 비교는 문자열 동등 비교다. `npm test | tail -20`이나 `cd sub && node --test`는 고정 명령 줄과 다르므로 측정이 아니다. 파이프로 실패를 가리는 길이 닫힌다.

같은 오라클의 `oracle_start`가 겹쳐 열리면 두 실행을 모두 버린다. 짝을 가를 수 없기 때문이다.

읽기 전용 셸 판정은 지금 있는 것을 쓴다 (코드: `handoff-store.mjs`의 `isStrictlyReadOnlyShell`). 읽기 전용이 아닌 셸 명령은 파일을 고쳤다고 보고 `write` 줄을 남긴다.

#### 2.3.4 영수증 스키마

영수증은 `verify_completion`이 만들고 `<dataDir>/receipts/<conversationKey>/<digest>.json`에 원자적으로 쓴다.

```json
{
	"v": 1,
	"kind": "hstack.receipt",
	"planId": "hp_3f9c2a1b7d4e5f60",
	"conversationKey": "...",
	"turnStartStepIndex": 12,
	"tier": { "declared": 2, "observed": 2 },
	"base": { "head": "<oid>", "tree": "<oid>" },
	"tree": "<oid>",
	"changed": ["scripts/ham/tier.mjs", "test/ham-tier.test.mjs"],
	"scopeDrift": [],
	"lastWriteLine": 8,
	"oracles": [
		{
			"unit": "tier",
			"commandLine": "node --test test/ham-tier.test.mjs",
			"oracleDigest": "<sha256>",
			"expect": "red",
			"pinLine": 3,
			"pre": { "line": 5, "ok": false, "at": "2026-11-29T08:58:10.000Z" },
			"post": { "line": 10, "ok": true, "at": "2026-11-29T08:59:40.000Z" }
		}
	],
	"run": null,
	"audit": { "mode": "none", "via": null, "verdict": null },
	"verdict": "PASS",
	"issuedAt": "2026-11-29T09:00:00.000Z",
	"digest": "<sha256>"
}
```

요구서의 세 요소는 이렇게 들어간다.

| 요소 | 필드 | 만드는 방법 |
| --- | --- | --- |
| 종료 상태 | `oracles[].pre`, `oracles[].post` | 훅이 호스트에게 받은 성공과 실패를 적은 줄. `line`은 기록 파일의 줄 번호다. |
| 트리 digest | `base.tree`, `tree` | 실제 인덱스를 복사한 비공개 인덱스에 `git add -A`를 하고 `git write-tree`를 부른다. 작업 트리와 사용자의 인덱스와 참조는 바뀌지 않는다. |
| 오라클 해시 고정 | `oracleDigest` | `sha256(canonical(gateArgv) + NUL + git ls-tree -r <tree> -- <oracleScope>)` |

`changed`는 `base.tree`와 `tree`의 차이다. 서버가 계산하고 모델의 보고를 쓰지 않는다. `digest`는 `digest` 필드를 뺀 나머지를 `canonical`로 직렬화한 값의 SHA-256이다 (코드: `scripts/graph/fingerprint.mjs`).

Tier 3에서는 `oracles`가 비고 `run`이 채워진다. 값은 서버가 Run 상태에서 읽는다.

```json
"run": { "id": "ham-3f9c", "status": "completed", "accepted": "<oid>", "landed": "<oid>", "mode": "ff-only", "units": { "accepted": 5 }, "rounds": 1 }
```

#### 2.3.5 판정

`judgeReceipt(receipt, now)`는 순수 함수다. `now`는 판정 시점에 다시 계산한 오라클 해시다. 위에서 아래로 보고 첫 번째로 맞는 행의 값을 낸다.

| 순서 | 조건 | 판정 |
| --- | --- | --- |
| 1 | `run`이 있고 `run.status`가 `completed`가 아니거나 `run.accepted`가 없다. | `RUN_INCOMPLETE` |
| 2 | 통과한 실행 기록이 없는 오라클이 있다. | `NO_RUN` |
| 3 | 가장 최근 실행이 실패인 오라클이 있다. | `FAIL` |
| 4 | `post.line < lastWriteLine`인 오라클이 있다. | `STALE` |
| 5 | `now.oracleDigest != oracleDigest`인 오라클이 있다. | `ORACLE_MUTATED` |
| 6 | `tier.declared == 2`이고 `expect == "red"`인 오라클에 `pinLine`과 `post.line` 사이의 실패 기록이 없다. | `NO_RED` |
| 7 | `tier.declared == 2`이고 `expect == "green"`인 오라클에 `pinLine`과 첫 `write` 줄 사이의 통과 기록이 없다. | `NO_BASELINE` |
| 8 | `scopeDrift`가 비지 않았다. | `SCOPE_DRIFT` |
| 9 | `run`이 없고 오라클이 없고 바뀐 경로에 코드 파일이 있다. | `NO_ORACLE` |
| 10 | 그 밖 | `PASS` |

6번과 7번은 계획의 티어가 2일 때만 본다. Tier 3은 0.2절대로 실패 선행을 요구하지 않는다.

3단계 구현에서 이 표와 달라진 점은 넷이다.

- 2번 앞에 `NOT_PINNED`를 두었다. 고정 기록이 없는 오라클은 해시를 비교할 기준이 없다. Tier 1 계획은 계획과 함께 고정되므로, Tier 1에서 이 판정은 쓰기 뒤에 처음 보는 오라클에만 나온다.
- 1번 `RUN_INCOMPLETE`는 4단계에서 연다. 3단계의 영수증은 Tier 1과 2 계획만 다루고, Tier 3 계획의 턴은 4단계 전까지 원장 대조 방식으로 판정한다.
- 영수증을 계산하지 못하면 `RECEIPT_ERROR`로 반려한다. `verify_completion` 처리 전체의 예외는 아직 기존처럼 `[완료 검증 생략]`으로 바뀐다(F22 일부만 구현).
- 실행 중 부작용 판정(`ORACLE_SIDE_EFFECT`)은 두지 않았다. 측정을 호스트의 셸 도구가 하므로 서버는 실행 앞뒤의 트리를 잴 수 없다.

3단계 감사에서 더한 규칙은 여덟이다.

- 같은 턴에 다시 세운 계획은 첫 계획의 `planId`, 기준 트리, 고정 기록을 물려받는다. 한 번 Tier 1이나 2였던 턴은 계속 영수증으로 판정하고 Tier 3으로 올라가지 않는다. Tier 1에서 이미 고정한 단위는 다시 고정하지 않는다.
- 통과한 오라클 실행이 끝날 때 훅이 트리 OID를 남긴다. 판정 시점의 트리와 다르거나 트리를 남기지 못했으면 `STALE`이다. 배경 셸처럼 훅이 보지 못한 쓰기도 이 규칙에 걸린다.
- Agy `run_command`의 `Cwd` 인자가 저장소 루트가 아니면 측정이 아니라 쓰기로 기록한다.
- 오라클은 단위 이름이 아니라 `gateArgv`와 `oracleScope`로 만든 키로 추적한다. 고정, 실행, 판정이 모두 이 키를 쓴다. 이름만 바꾼 재계획은 처음 고정을 물려받는다.
- green 기준선은 계획의 첫 쓰기보다 앞선 통과만 인정한다. 쓰기의 종류는 가리지 않는다. 오라클 범위는 모델이 정하므로 범위 안의 쓰기가 테스트 작성인지 구현인지 코드로 가를 수 없다. 대신 스킬이 green 단위를 어떤 쓰기보다 먼저 고정하고 실행하게 한다. Tier 1은 쓰기가 생긴 뒤 처음 보는 오라클을 고정하지 않으므로 그 오라클은 `NOT_PINNED`로 남는다.
- 여러 단위가 같은 명령 줄을 쓰면 한 번의 실행이 그 단위들의 오라클을 모두 측정한다.
- 서로 다른 단위의 `oracleScope`가 겹치면 쿼크를 거절한다. `gateArgv`, `oracleScope`, `expect`가 모두 같아 한 오라클을 나눠 쓰는 경우만 허용한다.
- 이 턴이 첫 계획 전에 저장소 안의 파일을 이미 바꿨으면 계획을 거절한다(`ERR_HAM_WRITES_BEFORE_PLAN`). 쓰기 감지는 `verify_completion`과 같이 원장의 도구 쓰기에 셸 쓰기 병합을 더하고, 저장소 밖 경로는 뺀다. 그 턴은 영수증 없이 기존 원장 대조로 판정되므로 완화되는 검사가 없다. 영수증 방식에서도 `R4_UNREPORTED_MODIFIED`는 그대로 적용한다.

이 표가 막는 거짓 완료는 다섯이다.

- 테스트를 약하게 고쳐 통과시킨다. 5번이 막는다. 오라클 범위의 바이트가 고정 이후 바뀌면 영수증이 무효다.
- 원래 통과하던 테스트로 완료를 주장한다. 6번이 막는다. 같은 오라클이 고정 뒤에 실패한 기록이 있어야 한다.
- 통과를 본 뒤 코드를 더 고친다. 4번이 막는다.
- 실행하지 않은 명령을 실행했다고 보고한다. 실행 기록은 훅이 적으므로 보고할 자리가 없다.
- 파이프로 실패를 가린다. 2.3.3의 문자열 비교가 막는다.

#### 2.3.6 `verify_completion` 결합

입력 스키마는 바꾸지 않는다. 서버가 세션과 턴으로 이 턴의 계획을 찾는다. 계획이 있으면 인자가 무엇이든 영수증 방식으로만 판정한다. 계획이 없으면 지금의 원장 대조 방식 그대로다.

계획을 인자로 받지 않는 이유가 있다. 인자로 받으면 모델이 영수증 방식에서 반려된 뒤 그 인자를 빼고 다시 불러 원장 방식으로 통과할 수 있다. Stop 훅은 마지막 쓰기 뒤에 통과한 게이트 호출이 하나라도 있는지만 본다 (코드: `stop.mjs:89`).

영수증 방식에서 `decideGate`의 규칙은 이렇게 바뀐다. `decideGate`에는 `context.receipt` 하나를 더 넘긴다.

| 규칙 | 원장 방식의 근거 | 영수증 방식의 근거 |
| --- | --- | --- |
| `R2_STALE_VERIFICATION` (`decide-gate.mjs:2288`) | 전사의 명령 실행 시점 | 판정표 2번, 4번 |
| `R3_CONCEALED_FAILURE` (`:2336`) | 전사의 명령 결과 텍스트 | 판정표 3번 |
| `R4_UNREPORTED_MODIFIED` (`:2350`) | `modified_files` 자기 보고 | 그대로 적용한다(3단계 감사로 바꿈). |
| `R5_FABRICATED_COMMAND` (`:2372`) | 보고한 명령과 전사 대조 | 해당 없음 |
| `R6_PHANTOM_MODIFIED` (`:2382`) | `modified_files` 자기 보고 | 대조하지 않는다. |
| `R1`, `R7`, `R8`, `R9` | 그대로 | 그대로 |

영수증이 `PASS`가 아니면 판정 코드 한 줄을 사유로 반려한다.

계획이 있는 턴에서 서버 안에 오류가 나면 반려한다. 지금의 처리는 오류를 `[완료 검증 생략]`으로 바꾸는데 (코드: `server.mjs:671`) 그 판정은 통과 계열이다 (코드: `PASSING_VERDICTS`).

응답은 2 KB 이하이고 첫 줄이 고정 문법이다.

```
HSTACK-RECEIPT v1 PASS 9f2c...e1
[완료 검증 통과] 오라클 1개가 고정 뒤 실패했다가 통과했습니다.
```

Stop 훅은 지금처럼 전사에서 통과한 게이트 호출을 찾는다. 게이트 결과가 16,384자 이상이면 전사 판독기가 버리므로 (코드: `claude-transcript.mjs:181`) 2 KB 상한을 테스트로 고정한다. Stop의 판정 파서는 알려진 머리줄이 나올 때까지 줄을 건너뛴다 (독립 검토가 확인). 새 첫 줄이 그 경로를 깨지 않는다.

### 2.4 기둥 D: 설치, 점검, 교차 감사

#### 2.4.1 `setup`

진입점은 `node scripts/setup.mjs <setup|doctor|uninstall>`이다. npm 패키지가 아니므로 `PATH`에 명령을 두지 않는다.

`setup`의 각 단계는 지금 상태를 읽고 목표와 다를 때만 바꾼다. 바꾼 것은 설치 원장에 남긴다. 원장은 `${XDG_STATE_HOME:-~/.local/state}/hstack/install.json`이다.

| 단계 | 읽는 상태 | 목표와 다를 때 하는 일 |
| --- | --- | --- |
| 1 | `node --version`, `git --version` | Node 18 미만이거나 `git merge-tree --write-tree`가 없으면 멈춘다. |
| 2 | `claude --version`, `agy --version` | 없는 호스트는 건너뛴다. 실패로 치지 않는다. |
| 3 | `~/.claude/settings.json`의 `showThinkingSummaries` | `true`가 아니면 `true`로 쓴다. 임시 파일에 쓰고 `rename`한다. |
| 4 | `claude plugin list`의 `hstack` 항목 | 없으면 마켓플레이스를 더하고 설치한다. |
| 5 | `agy plugin list --json`의 `hstack` 항목과 설치본 내용 해시 | 없거나 해시가 체크아웃과 다르면 `agy plugin uninstall hstack` 다음 `agy plugin install <checkout>`을 부른다. |
| 6 | 없음 | `doctor`를 실행해 결과를 보여 준다. |

5단계가 버전이 아닌 내용 해시를 보는 이유가 있다. `agy`는 플러그인을 복사해 설치한다. 지금 이 머신의 설치본은 버전이 `0.5.1`로 같지만 체크아웃과 36개 경로가 다르다 (실측). Claude Code는 체크아웃을 그대로 읽는다 (실측: `Read from: /root/work/hstack`).

4단계의 마켓플레이스 위치는 구현 첫 테스트에서 정한다. 1안은 저장소 안의 `.claude-plugin/marketplace.json`에 `"source": "./"`를 두는 것이다. `claude plugin validate --strict`가 받지 않으면 2안으로 간다. 2안은 체크아웃의 부모 디렉터리에 마켓플레이스 파일을 두는 지금 방식이다. 심볼릭 링크를 거치는 방식은 `Path escapes plugin directory`로 실패한다 (기존 운영 기록).

원장 스키마는 이렇다.

```json
{
	"v": 1,
	"checkout": "/root/work/hstack",
	"firstInstalledAt": "2026-11-29T09:00:00.000Z",
	"steps": [
		{ "id": "claude.settings.showThinkingSummaries", "file": "/root/.claude/settings.json", "had": false, "prev": null, "wrote": true },
		{ "id": "claude.marketplace", "name": "hstack-local", "added": true },
		{ "id": "claude.plugin", "ref": "hstack@hstack-local", "installed": true },
		{ "id": "agy.plugin", "name": "hstack", "installed": true, "prevDigest": null }
	]
}
```

멱등 규칙은 넷이다.

1. 두 번째 `setup`은 원장의 `had`와 `prev`를 덮어쓰지 않는다. 첫 설치 전의 값이 남는다.
2. 이미 목표 상태인 단계는 원장에 `wrote: false`로 남기고 아무것도 바꾸지 않는다.
3. 도중에 실패하면 끝난 단계만 원장에 있다. 다시 실행하면 남은 단계만 수행한다.
4. `settings.json`은 `showThinkingSummaries` 키 하나만 건드린다. 나머지 키와 키 순서는 보존한다.

`uninstall`은 원장을 거꾸로 읽는다.

- `wrote: true`인 단계만 되돌린다.
- 지금 값이 `setup`이 쓴 값과 같을 때만 되돌린다. 사용자가 그 뒤에 바꾼 값은 건드리지 않고 보고에 적는다.
- `had: false`면 키를 지우고 `had: true`면 `prev`를 다시 쓴다.
- 플러그인 데이터는 남긴다. `audit.jsonl`과 핸드오프 스냅샷이 여기 있다. `--purge`를 줬을 때만 지운다.
- 원장에 없는 것은 지우지 않는다.

#### 2.4.2 `doctor`

`doctor`는 10초 안에 반환한다. 탐침은 병렬로 돌리고 각 탐침은 8초에서 끊는다. 시간 안에 끝나지 않은 탐침은 `unknown`으로 보고한다. 기본 실행은 모델을 한 번도 부르지 않는다.

| ID | 재는 것 | 방법 | 통과 조건 | 실측 시간 |
| --- | --- | --- | --- | --- |
| D1 | 호스트 버전 | `claude --version`, `agy --version`, `node --version`, `git --version` | 최소 버전 이상. 검증한 버전과 다르면 `changed`를 표시한다. | 0.3초 미만 |
| D2 | 플러그인 등록과 내용 일치 | `claude plugin list`, `agy plugin list --json`, 설치본 내용 해시 | 양쪽 `enabled`. `agy` 설치본 해시가 체크아웃과 같다. | 1.1초, 0.25초 |
| D3 | Claude 프롬프트 도달 | 무장 파일을 만들고 `claude -p "/ham-mode doctor-probe <nonce>"`를 실행한다. 훅이 페이로드 키를 적고 `decision: block`을 낸다. | 키 집합이 기대와 같다. `prompt`가 원문과 같다. `total_cost_usd`가 0이다. | 4.4~4.9초 |
| D4 | `agy` 프롬프트 도달 | 같은 무장 파일 방식. 훅이 `terminationBehavior: "terminate"`를 낸다. | `lastUserInput`이 원문과 같다. `invocationNum`이 0이다. | 미실측 |
| D5 | 호스트 알림 형식 변화 | 최근 전사 5개의 끝 1 MB에서 `<task-notification`을 담은 사용자 레코드를 모은다. | 모은 레코드가 모두 `isHostGeneratedPrompt`에 맞는다. 표본이 없으면 `unknown`. | 미실측 |
| D6 | 훅의 닫힌 실패 | 깨진 JSON을 `scripts/hooks/claude.mjs PreToolUse`에 넣는다. | 종료 코드 0과 `permissionDecision: "deny"`가 나온다. | 0.1초 |
| D7 | 훅 지연 | 합성 페이로드로 핸들러 6종을 5회씩 돌린다. | 최댓값이 시간 제한의 절반인 2.5초 아래다. | 70~103 ms |
| D8 | 주입 예산 | 주입 상수의 바이트 수와 `rules/AGENTS.md`의 글자 수를 센다. | 주입 하나 1,200 B 이하, 합계 4,096 B 이하, 규칙 파일 10,000자 이하. | 즉시 |
| D9 | 사고 블록 노출 | `settings.json`의 값과 최근 전사의 `thinking` 블록 가운데 비지 않은 비율 | 설정이 `true`다. 표본이 있으면 비율이 0보다 크다. | 미실측 |
| D10 | MCP 서버 | `scripts/mcp/server.mjs`를 띄워 `initialize`와 `tools/list`를 보낸다. | 2초 안에 도구 3개가 온다. | 미실측 |
| D11 | git 기능 | `git merge-tree --write-tree HEAD HEAD`, `assertLocalFs` | 둘 다 성공 | 0.1초 미만 |

D3의 시간은 임시 플러그인으로 잰 값이다 (실측 3회). 무장 파일 방식도 `claude -p` 기동이 대부분을 차지할 것으로 본다 (추정). D7의 값은 핸들러 3종을 한 번씩 잰 것이다 (실측).

`rules/AGENTS.md`는 1,792자이고 4,236 B다 (실측). Claude Code의 10,000자 상한의 18%다.

무장 파일 방식은 이렇게 동작한다.

1. `doctor`가 128비트 난수 `nonce`를 만들고 `<dataDir>/doctor/<nonce>.arm`을 쓴다.
2. `doctor`가 프롬프트 `/ham-mode doctor-probe <nonce>`로 호스트 CLI를 실행한다.
3. 라우터는 프롬프트가 이 형식에 정확히 맞고 무장 파일이 있을 때만 탐침으로 동작한다. 페이로드의 키 이름과 `prompt` 필드를 `<nonce>.out`에 쓰고 무장 파일을 지운다. 그리고 프롬프트를 막는다.
4. 무장 파일이 없으면 평범한 프롬프트로 다룬다.

탐침이 하는 일은 막는 것뿐이다. 모델이 이 문구를 스스로 내도 무장 파일이 없으면 아무 일도 없다.

모델을 부르는 탐침은 `doctor --live`에만 둔다. 10초 예산 밖이고 비용이 든다.

| ID | 재는 것 | 방법 |
| --- | --- | --- |
| L1 | 사고 텍스트 실제 노출 | `claude -p --thinking-display summarized --output-format stream-json`으로 한 턴을 돌려 `thinking` 블록의 길이를 본다. |
| L2 | 호스트 쪽 훅 시간 초과 처리 | 시간을 넘기는 `PreToolUse` 훅을 둔 임시 플러그인으로 도구 호출 한 번을 일으킨다. |
| L3 | 실제 알림 페이로드 | 백그라운드 명령 하나를 끝내고 `UserPromptSubmit`에 온 `prompt`를 적는다. |
| L4 | 셸 실행의 성공과 실패 신호 | 성공하는 명령과 실패하는 명령을 한 번씩 실행시켜 훅에 온 이벤트 이름과 필드를 적는다. |

종료 코드는 셋이다. 0은 실패가 없다는 뜻이다. 1은 실패한 탐침이 있다는 뜻이다. 2는 사용법 오류다. `--strict`를 주면 `unknown`도 1이 된다. `--json`은 결과를 JSON 한 줄로 낸다.

#### 2.4.3 교차 감사

기본값은 꺼짐이다. `config.json`의 `crossAudit`가 `"agy"`, `"claude"`, `"auto"` 가운데 하나일 때만 동작한다. `auto`는 지금 호스트의 반대편을 고른다.

실행 방식은 오라클과 같다. 모델이 셸 도구로 고정 명령 줄 하나를 실행하고 훅이 그 실행을 적는다.

```sh
node "$PLUGIN_ROOT/scripts/ham/cross-audit.mjs"
```

이 스크립트는 인자를 받지 않는다. 이 턴의 계획과 설정에서 감사관, 대상 트리, 시간 제한을 읽는다. 모델이 줄 수 있는 것은 브리프 파일 하나다. 스크립트는 통과면 0, 그 밖이면 1로 끝난다. 결과는 `<dataDir>/ham/audits/<planId>.json`에 쓴다. `verify_completion`은 훅 기록에 이 실행의 `oracle_start`와 `oracle_end`가 있을 때만 그 파일을 읽는다.

| 계약 | 값 | 집행 방법 |
| --- | --- | --- |
| 실행 파일 | `PATH`의 공식 `claude`와 `agy`. 수정하지 않는다. | `spawn(bin, argv, { shell: false })` |
| 인증 | 각 CLI가 자기 로그인만 쓴다. `hstack`은 토큰과 자격증명 파일을 읽지 않는다. | 자식 환경 변수를 허용 목록으로 만든다. |
| 환경 변수 허용 목록 | `PATH`, `HOME`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `XDG_*`, `HSTACK_CROSS_AUDIT_DEPTH` | `ANTHROPIC_*`, `CLAUDE_*`, `PLUGIN_*`, `GEMINI_*`, `GOOGLE_*`는 넘기지 않는다. |
| 시간 제한 | 기본 180초, 상한 600초 | 프로세스 그룹에 `SIGKILL`. `measureGate`의 방식과 같다 (코드: `verify-gate.mjs`). |
| 읽기 전용 | 감사는 저장소가 아닌 일회용 사본에서 돈다. | `git archive <tree>`로 임시 디렉터리에 풀고 그곳을 작업 디렉터리로 준다. |
| 원본 불변 확인 | 감사 앞뒤로 원본의 트리 OID와 `git status --porcelain=v2`를 비교한다. | 다르면 결과를 버리고 `ERR_AUDIT_MUTATED`를 낸다. 자동으로 되돌리지 않는다. |
| 재귀 방지 | `HSTACK_CROSS_AUDIT_DEPTH=1`을 넘긴다. | 값이 1 이상인 프로세스에서는 스크립트가 바로 끝난다. |
| 횟수 | 턴당 1회, 관측 티어 2 이상 | 계획 파일의 카운터 |
| 출력 | 마지막 비지 않은 줄이 `[감사 판정: 통과]` 또는 `[감사 판정: 반려]` | 기존 태그를 쓴다 (코드: `constants.mjs`). 본문은 64 KB까지 파일로 남긴다. |

감사관을 부르는 명령은 실측한 플래그만 쓴다.

```sh
# 감사관이 Claude일 때. 브리프는 표준 입력으로 준다.
claude -p --agent hstack:hstack-auditor --allowedTools Read Glob Grep \
	--output-format json --no-session-persistence --max-budget-usd "$BUDGET"

# 감사관이 agy일 때. 프롬프트에는 브리프 파일 경로만 넣는다.
agy -p "$PROMPT" --agent hstack-auditor --mode plan --sandbox \
	--print-timeout 180s --output-format json
```

Claude 쪽은 호스트가 감사관의 도구를 `Read`, `Glob`, `Grep`으로 묶는다 (코드: `host-adapter.mjs`의 `readOnlySubagent: "enforced"`). `agy` 쪽은 프롬프트와 훅 수준의 제한이다 (코드: `readOnlySubagent: "prompt"`). `--mode plan`과 `--sandbox`가 쓰기를 막는 범위는 재지 않았다 (미확인). 그래서 읽기 전용 보장은 플래그가 아닌 사본 격리와 원본 불변 확인에 건다.

감사 세션 안에서도 `hstack` 훅이 돈다. 브리프는 `[hstack:독립감사]` 표식 줄로 시작하므로 역할이 `auditor`로 잡힌다. 그 역할의 세션에서는 라우터가 `ham` 안내를 주입하지 않고 셸 도구와 쓰기 도구가 거부된다 (코드: `pre-tool-gate.mjs:456`).

교차 감사 실행은 셸 도구 호출이다. 다른 구독을 쓰는 호출을 사용자가 호스트의 승인 화면에서 본다.

실패했을 때의 순서는 이렇다.

1. 결과가 `error`면 같은 호스트의 `hstack-auditor`로 넘어간다. `error`는 실행 파일 없음, 로그인 안 됨, 시간 초과, 판정 줄 없음, 원본 변경이다.
2. 영수증의 `audit`에 `{ "mode": "same-host", "crossAttempt": "error:<code>" }`를 남긴다.
3. 같은 호스트 감사도 실패하면 지금 있는 `PASS_WITH_AUDIT_DEGRADATION` 경로를 따른다.

교차 감사의 실패는 작업의 실패가 아니다.

## 3. 적대적 자가 반증과 봉쇄표

각 행의 `증명`은 5절의 테스트 ID다. 그 테스트가 실패하면 봉쇄가 깨진 것이다. 1번에서 6번은 독립 검토가 첫 판에서 찾아낸 공격이다.

| # | 공격 | 피해 | 봉쇄 구조 | 증명 | 남는 위험 |
| --- | --- | --- | --- | --- | --- |
| 1 | 검증 명령 자리에 임의 명령을 넣어 `hstack`이 실행하게 한다. | 승인과 서킷브레이커 없이 파일이 바뀐다. | 서버는 모델이 준 명령을 실행하지 않는다. 검증 명령은 셸 도구로만 실행되고 기존 게이트를 그대로 거친다 (2.3.3). | F21, P13 | 없음. 실행 경로가 없다. |
| 2 | 영수증 방식에서 반려되면 계획을 빼고 다시 부른다. | 원장 방식으로 통과한다. | `verify_completion`은 계획을 인자로 받지 않는다. 서버가 턴의 계획을 직접 찾는다 (2.3.6). | F12 | 없음 |
| 3 | 끄려는 말로 모드를 켠다. `ham 모드 해제`, `turn off ham mode` | 원하지 않은 자율 실행 | 앞뒤 부정어 목록 (2.1.4) | N18 | 목록에 없는 부정 표현은 켜진다. |
| 4 | 실패가 남은 Tier 3 Run에서 착륙을 부른다. 수리할 수 없는 상태를 수리한다. | 엔진 오류로 흐름이 멎는다. | `land`는 `completed`에서만 부른다. 수리 대상은 엔진이 받는 두 상태뿐이다 (2.3.1, 2.3.2). | F6, F26 | 엔진 전체 흐름은 실행해 보지 않았다 (6절 11번). |
| 5 | 같은 실패가 되풀이되는데 정체 판정이 걸리지 않는다. | 수리가 상한까지 돈다. | 실패 지문에서 출력 해시를 뺐다. Run 전체 시도 수를 `maxAttempts`로 막는다 (2.3.2). | F5, F27 | 실행마다 종료 코드가 바뀌는 실패는 정체로 잡히지 않는다. 라운드 상한이 막는다. |
| 6 | 파이프로 실패를 가린다. `npm test \| tail -20` | 실패한 검증이 통과로 적힌다. | 고정 명령 줄과 문자열이 완전히 같은 실행만 측정이다 (2.3.3). | F19 | 없음 |
| 7 | `hammer`, `` `ham` ``, `/usr/local/ham`, 펜스 안의 `ham으로 해`로 모드를 켠다. | 원하지 않은 자율 실행 | 낱말 전체 일치와 네 단계 정제 (2.1.3, 2.1.4). 부분 일치 규칙이 없다. | N1~N8, N20 | 다섯 부류는 구조상 맞을 수 없다. 펜스와 백틱의 변형은 테스트로 고정한다. |
| 8 | `<task-notification>` 안에 `ham으로 해`를 넣는다. | 백그라운드 작업 출력이 모드를 켠다. | 판정 3번이 정규화 전 원문에 `isHostGeneratedPrompt`를 적용한다. 그런 프롬프트는 턴도 열지 않는다. | N9, F1 | 호스트가 태그 이름을 바꾸면 뚫린다. D5와 L3이 잡는다. |
| 9 | 긴 문서를 붙여넣는다. 그 안에 `ham`이 있다. | 문서의 낱말이 지시로 읽힌다. | 16,384자 상한, 인용줄과 따옴표 구간 제거, 한 턴 한정 | E1, N10, N11 | 사용자가 따옴표 없이 붙여넣은 짧은 평문은 지시와 가를 수 없다. |
| 10 | 대상 명사나 음식 뜻의 `ham`. `ham을 분류하는 코드`, `I ate ham for lunch` | 주입문 하나가 낭비된다. | 방식 조사만 받는다. 맨 낱말은 처음과 끝만 받는다. 스팸 문맥을 뺀다. 주입문이 파일을 바꾸지 않는 요청에서 스스로 물러난다. | N12, N19 | `분류 결과는 ham`처럼 한글 문장 끝의 `ham`은 켜진다. 피해는 주입문 519 B다. |
| 11 | Tier 3에서 수리가 끝없이 돈다. | 토큰과 시간이 무한히 든다. | `V`가 엄격히 줄 때만 다음 라운드, 최대 3라운드, 엔진의 수리 깊이 2, `maxAttempts` | F4, F5, F27 | 모델이 `converge`를 부르지 않고 수리를 계속할 수 있다. 엔진의 깊이 상한과 시도 상한이 멈춘다. |
| 12 | 단순 수정에 그래프를 띄운다. | 워크트리와 작업자 비용 | 티어는 `decideTier`가 계산한다. Tier 3은 조건 열한 개를 모두 요구한다. `graph compile`이 다시 본다. | P7, E4, E5, E13 | 모델이 단위를 부풀려 낼 수 있다. `estimatedMinutes`는 자기 보고다. |
| 13 | 큰 변경을 작은 계획으로 내고 한 턴에 끝낸다. | 감사 없이 큰 변경이 들어간다. | 완료 시점에 서버가 바뀐 경로로 관측 티어를 다시 잰다. 위험 분류기가 감사를 붙인다 (2.2.4). | F7, E6 | 변이 뒤에는 실패 선행을 증명할 수 없다. 영수증에 `tier.declared`와 `tier.observed`가 다르게 남는다. |
| 14 | 미커밋 변경이 있는 상태에서 Tier 3을 띄운다. | 작업자가 옛 기반에서 일한다. 착륙이 사용자 변경을 덮는다. | `dirtyOverlap`이 비지 않으면 Tier 3이 아니다. 엔진은 겹치는 경로를 `ERR_LAND_DIRTY`로 막는다. | E7, F8 | 범위 밖의 미커밋 변경은 작업자에게 보이지 않는다. 범위 선언이 틀리면 영향을 받는다. |
| 15 | 호스트의 워크트리 격리와 엔진 워크트리를 섞는다. 작업자가 범위 밖을 고친다. | 봉인기가 다른 트리를 본다. | 스킬이 엔진의 `worktreePath`만 쓰게 한다. 봉인기는 범위 밖 변경이 있으면 그 단위를 실패시킨다 (코드: `seal.mjs:234`). | P9 | 범위 밖 변경은 버려지지 않고 단위 실패가 된다. 수리 라운드가 든다. |
| 16 | 훅이 5초를 넘긴다. | 주입이 버려져 모드가 조용히 꺼진다. | 감지는 2.73 ms다. 라우터 전체는 84 ms였다 (실측). 명시 호출은 호스트의 스킬 확장으로도 동작한다. | F2, E2, D7 | git이 멎으면 턴 스냅숏 단계에서 시간을 넘길 수 있다. 그때는 평소 동작으로 떨어진다. |
| 17 | 쿼크 분해가 한국어 사고 규칙과 부딪힌다. | 사고 언어 감시가 울린다. 추론이 길어진다. | 쿼크는 도구 인자로만 쓴다. 스킬과 주입문은 한국어다. 엔진 출력은 요약하지 않는다 (2.2.1, 2.2.7). | P10, E8 | 모델이 추론에 쿼크를 풀어 쓸 수 있다. 기존 감시가 그대로 잡는다. |
| 18 | 테스트를 고쳐 통과시킨다. 통과하던 테스트를 증거로 낸다. 다시 고정해 해시를 바꾼다. | 거짓 완료 | `oracleDigest` 고정, 고정 뒤 실패 기록 요구, `STALE`, 다시 고정하면 기록 폐기 (2.2.5, 2.3.5) | F9, F10, F11, F25 | `oracleScope` 밖의 테스트 헬퍼를 약하게 고치는 길이 남는다. 범위 안의 파일을 고치는 오라클도 잡지 못한다. 감사관이 본다. |
| 19 | 훅 기록 파일이나 영수증 파일을 손으로 쓴다. | 거짓 통과 | Stop 훅은 전사의 MCP 도구 결과를 본다. 도구 결과는 호스트가 적는다. 기록 파일을 고치는 셸 명령도 전사에 남는다. | F22 | 같은 사용자 권한으로 파일을 직접 고치면 뚫린다. 상시 권한 분리 없이는 막지 못한다. 지금의 게이트와 같은 수준이다. |
| 20 | `되묻지 않는다`를 이유로 안전장치를 건너뛴다. | 파괴적 변경이 표결 없이 들어간다. | 주입문과 스킬이 사전검토와 서킷브레이커를 위에 둔다. `PreToolUse` 게이트는 `ham`과 무관하게 돈다. 서버에는 실행 경로가 없다. | F13 | 없음. 게이트는 훅에서 집행된다. |
| 21 | 교차 감사가 Claude 자격증명을 `agy`에 넘긴다. | 구독 경계 위반 | 자식 환경 변수 허용 목록. `hstack`은 자격증명 파일을 읽지 않는다 (2.4.3). | F14 | 각 CLI가 `HOME` 아래의 자기 로그인 파일을 읽는 것은 정상 동작이다. |
| 22 | 교차 감사 프로세스가 저장소를 고친다. | 감사가 변경을 만든다. | 일회용 사본에서 실행하고 원본의 앞뒤를 비교한다. | F15 | 감사관이 절대 경로로 원본을 고치면 탐지만 된다. 되돌리지는 않는다. |
| 23 | `doctor` 탐침 문구로 프롬프트를 막는다. | 서비스 거부 | 일회용 무장 파일이 있을 때만 탐침이다. 한 번 쓰면 지운다. | F16 | 없음 |
| 24 | `uninstall`이 사용자가 바꾼 설정을 지운다. | 설정 손실 | 원장의 값과 지금 값이 같을 때만 되돌린다. 임시 파일과 `rename`으로 쓴다. | F17, E10 | 원장 파일을 잃으면 되돌리지 못한다. 그때는 아무것도 지우지 않는다. |

## 4. 파일별 변경 계획

### 4.1 새 파일

| 경로 | 책임 | 의존 |
| --- | --- | --- |
| `scripts/ham/detect.mjs` | `detectHamTrigger`. 순수 함수. | `host/claude-transcript.mjs`의 `isHostGeneratedPrompt`, `analyzer/stripper.mjs`의 `stripInlineCode` |
| `scripts/ham/tier.mjs` | 쿼크 스키마 검증, `decideTier`, `toGraphSpec`, 명령 줄 직렬화. 순수 함수. | `graph/admission.mjs`의 `compileGraph`, `pathSet`, `covers` |
| `scripts/ham/runs.mjs` | 훅 기록 파일에 한 줄 더하기와 읽기 | 없음 |
| `scripts/ham/receipt.mjs` | 트리 OID 계산, `oracleDigest`, 영수증 조립, `judgeReceipt`, 계획 파일 읽기와 쓰기 | `graph/git.mjs`, `graph/fingerprint.mjs`, `ham/runs.mjs` |
| `scripts/ham/converge.mjs` | `decideRound`, 실패 지문. 순수 함수. | 없음 |
| `scripts/ham/cross-audit.mjs` | 교차 감사 CLI. 환경 변수 허용 목록, 사본 격리, 원본 비교 | `graph/git.mjs` |
| `scripts/post-tool-use.mjs` | `PostToolUse` 훅 핸들러. `oracle_end` 줄을 쓴다. `agy`의 훅 진입점이기도 하다. | `ham/runs.mjs` |
| `scripts/setup.mjs` | `setup`, `doctor`, `uninstall`의 진입점과 원장 | `scripts/setup/probes.mjs` |
| `scripts/setup/probes.mjs` | 탐침 D1~D11과 L1~L4. 탐침 하나가 함수 하나다. | `host/host-adapter.mjs` |
| `skills/ham-mode/SKILL.md` | 2.2.7의 본문 | 없음 |
| `docs/rfc/0001-ham-mode.ko.md` | 이 문서 | 없음 |

`.claude-plugin/marketplace.json`은 2.4.1의 1안이 통과할 때만 더한다.

### 4.2 고치는 파일

| 경로 | 바꾸는 것 |
| --- | --- |
| `scripts/prompt-router.mjs` | 2.1.6의 `finish`, `capInjectSteps`, `doctor` 탐침 분기 |
| `scripts/pre-tool-gate.mjs` | 셸 도구의 명령 줄을 고정 오라클과 비교해 `oracle_start`를 쓴다. 쓰기 도구와 읽기 전용이 아닌 셸에서 `write`를 쓴다. 감사관과 검토관 세션의 `ham_plan`을 거부한다. |
| `scripts/hooks/claude.mjs` | `PostToolUse`와 `PostToolUseFailure` 분기에서 `post-tool-use.mjs`의 핸들러를 부르고 성공과 실패를 넘긴다. |
| `scripts/governance/constants.mjs` | `HAM_MODE_MARKER`, 주입문 두 개, `INJECT_STEP_BUDGET_BYTES`, `INJECT_TURN_BUDGET_BYTES`, `HAM_TOOL_NAME` |
| `scripts/governance/config.mjs` | `resolveHamMode`, `resolveCrossAudit` |
| `scripts/governance/decide-gate.mjs` | `context.receipt`가 있으면 2.3.6의 표대로 `R2`~`R6`의 근거를 바꾼다. 교차 감사 통과를 감사 판정으로 받는다. |
| `scripts/mcp/server.mjs` | `ham_plan` 도구. `verify_completion`이 턴의 계획을 찾아 영수증 방식을 강제한다. 계획이 있는 턴의 내부 오류를 반려로 바꾼다. 버전 `0.6.0`. |
| `scripts/host/mcp-session.mjs` | 세션 참조를 발급하는 도구 집합에 `ham_plan` 추가 (`:11`). 빠지면 Claude에서 호출이 모두 거부된다 (독립 검토의 실측). |
| `scripts/host/hook-response.mjs` | 세션 참조를 붙이는 도구 이름 정규식에 `ham_plan` 추가 (`:9`) |
| `.claude-plugin/hooks.json` | `PreToolUse` 정규식의 `(verify_completion\|manage_handoff)`에 `ham_plan` 추가 |
| `hooks.json` | `PostToolUse`에 `^run_command$` 매처와 `node ./scripts/post-tool-use.mjs`를 더한다. `PreToolUse`의 `mcp_hstack_.*`는 `ham_plan`을 이미 받는다. |
| `mcp_config.json` | `ham_plan`을 즉시 로드 도구로 등록 |
| `plugin.json`, `.claude-plugin/plugin.json` | 버전 `0.6.0` |
| `skills/graph/references/v2-write.md` | 계획자 절차에 `ham_plan(converge)` 한 줄 |
| `test/host-transport.test.mjs` | 양 호스트의 `ham` 주입 와이어 형식과 `ham_plan` 세션 참조 교체를 더한다 (P11, P12, F1, F3). 86행의 기존 테스트는 세션 참조를 교체하는 MCP 이름을 둘로 단언한다. 그 단언을 셋으로 고친다. |
| `test/tiers.mjs` | 새 테스트 파일을 `FAST`와 `FAULT`에 배정 |
| `README.md`, `README.ko.md` | `ham-mode`, `setup`, `doctor` 절 |

`scripts/stop.mjs`와 `scripts/graph/*`는 고치지 않는다. `verify_completion`의 입력 스키마도 그대로다.

### 4.3 구현 순서

각 단계는 테스트로 끝나고 다음 단계 없이도 병합할 수 있다.

1. `detect.mjs`와 라우터 주입, 스킬 본문. 이 단계만으로 주입이 동작하고 완료 검증은 지금의 원장 방식으로 돈다.
2. `tier.mjs`와 `ham_plan(plan)`.
3. `runs.mjs`와 훅 기록, `receipt.mjs`, `verify_completion`의 영수증 방식, `ham_plan(pin)`. 구현 전에 L4 탐침으로 양 호스트의 성공과 실패 신호를 확정한다.
4. `converge.mjs`와 `ham_plan(converge)`, 스킬의 Tier 3 절차. 구현 전에 엔진 전체 흐름을 한 번 실행해 6절 11번을 확인한다.
5. `setup.mjs`와 탐침.
6. `cross-audit.mjs`.

## 5. TDD 회귀 테스트 매트릭스

계층은 `test/tiers.mjs`의 것이다. `fast`에는 `spawnSync`, `SIGKILL`, 하위 프로세스 훅 실행을 쓰지 않는다.

### 5.1 정탐

| ID | 파일 | 입력 | 기대 | 계층 |
| --- | --- | --- | --- | --- |
| P1 | `ham-detect` | `/ham-mode 로그인 버그 고쳐`, `/hstack:ham-mode`, `  /HAM-MODE  리팩터링` | `explicit/slash` | fast |
| P2 | `ham-detect` | `ham으로 해`, `ham으로 해줘`, `이번엔 ham으로 가자`, `ham로 진행`, `ham으로 안전하게 고쳐` | `natural/josa` | fast |
| P3 | `ham-detect` | `ham모드`, `ham 모드로 진행해`, `햄모드로 처리해줘`, `햄 모드로 처리해줘`, `ham mode please` | `natural` | fast |
| P4 | `ham-detect` | `이 작업 ham`, `(ham) 캐시 계층 정리`, `ham, 테스트부터`, `HAM: 결제 모듈 분리`, `ham`, `use ham for this task`, `enable ham` | `natural/bare` | fast |
| P5 | `ham-detect` | `ＨＡＭ으로 해` (전각) | `natural/josa` | fast |
| P6 | `ham-detect` | `ham 말고 그냥 해. 아니다 ham으로 해` | `natural` (마지막 후보가 이긴다) | fast |
| P7 | `ham-tier` | 겹치지 않는 쓰기 단위 3개, 각 10분, 모두 `gateArgv` 있음, 깨끗한 트리 | `tier == 3`, `width == 3`, `f == 1` | fast |
| P8 | `ham-receipt` | 훅 기록이 `pin`, 실패, `write`, 통과 순서이고 오라클 해시가 같다. | `PASS` | fast |
| P9 | `ham-skill` | `skills/ham-mode/SKILL.md` | 6,000 B 이하. `worktreePath`, `converge`, `재설계`, `dirty-nonoverlap` 문구가 있다. | fast |
| P10 | `ham-skill` | 스킬 본문과 주입문 두 개 | 분석기의 한국어 판정을 통과한다. | fast |
| P11 | `host-transport` | Claude `UserPromptSubmit`, `prompt: "ham으로 해"` | `hookSpecificOutput.additionalContext`가 `[hstack:ham]`으로 시작하고 519 B다. | full |
| P12 | `host-transport` | `agy` `PreInvocation`, `invocationNum: 0`, `lastUserInput: "/ham-mode x"` | `injectSteps[0].systemMessage.systemMessage`가 424 B다. `ephemeralMessage` 키가 없다. | full |
| P13 | `ham-runs` | 고정 명령 줄과 같은 셸 실행의 `PreToolUse`, 이어서 `PostToolUse`와 `PostToolUseFailure` | `oracle_start` 한 줄, `ok: true`와 `ok: false`인 `oracle_end` 줄 | fast |

### 5.2 오탐

| ID | 파일 | 입력 | 기대 | 계층 |
| --- | --- | --- | --- | --- |
| N1 | `ham-detect` | `hammer로 못을 박자`, `chamber 설계 검토`, `GitHub PR 올려줘`, `shame on me`, `wham 효과음`, `Hamilton 경로 탐색` | `none` | fast |
| N2 | `ham-detect` | 닫힌 펜스 안의 `ham으로 해`, 물결 펜스 안의 `ham` | `none` | fast |
| N3 | `ham-detect` | 닫히지 않은 펜스 뒤의 `ham으로 해` | `none` | fast |
| N4 | `ham-detect` | `` `ham` 이 단어는 뭐야 ``, ``변수 `ham 으로 해` 를 지워`` | `none` | fast |
| N5 | `ham-detect` | `/usr/local/ham 경로 확인`, `src/ham/index.mjs 열어줘`, `https://example.com/ham 열어`, `C:\ham\x 경로` | `none` | fast |
| N6 | `ham-detect` | `ham.mjs 파일 수정`, `ham_mode 변수 이름 바꿔`, `ham-mode 스킬 문서 고쳐`, `ham2 서버`, `ham::init 호출`, `ham:8080 포트 확인` | `none` | fast |
| N7 | `ham-detect` | `ham@example.com 으로 보내`, `#ham 태그`, `$ham 값 출력`, `ham=1 설정`, `key:ham 값` | `none` | fast |
| N8 | `ham-detect` | `<b>ham</b>으로 강조된 글자 설명` | `none` | fast |
| N9 | `ham-detect` | `<task-notification>ham으로 해</task-notification>`, `<system-reminder>ham</system-reminder>`, `[Request interrupted by user]` | `none/host` | fast |
| N10 | `ham-detect` | `"ham으로 해"라는 문구를 번역해`, `“ham으로 해”를 영어로`, `'ham' 문자열 검색` | `none` | fast |
| N11 | `ham-detect` | `> ham으로 해` 다음 줄에 `이 인용문 설명해줘` | `none` | fast |
| N12 | `ham-detect` | `I ate ham for lunch`, `ham sandwich recipe`, `cook with ham` | `none` | fast |
| N13 | `ham-detect` | `ham 말고 그냥 해`, `ham 쓰지 마`, `ham으로 하지 말고 직접 해`, `ham 모드 말고 그냥 해`, `without ham`, `don't use ham`, `do not enable ham` | `none/negated` | fast |
| N14 | `ham-detect` | `햄`, `햄버거 먹자`, `햄 샌드위치`, `햄으로 볶음밥`, `그 햄은 맛있다` | `none` | fast |
| N15 | `ham-detect` | `/preflight ham으로 해`, `/ham-modex 테스트` | `none/other-slash` | fast |
| N16 | `ham-router` | 역할이 `auditor`인 세션에서 `ham으로 해` | 주입 없음 | fast |
| N17 | `ham-router` | `hamMode: "explicit"`에서 `ham으로 해` | 주입 없음 | fast |
| N18 | `ham-detect` | `ham 모드 해제`, `ham 모드 그만`, `turn off ham mode`, `ham mode off`, `ham 대신 직접 고쳐`, `ham 안 써`, `disable ham`, `stop ham mode` | `none/negated` | fast |
| N19 | `ham-detect` | `ham을 분류하는 코드 고쳐`, `ham이 뭐야`, `ham은 쓰지 마`, `ham 데이터셋 정리해`, `spam과 ham을 분류하는 코드 고쳐`, `스팸 말고 ham으로 분류해`, `update the ham modem driver` | `none` | fast |
| N20 | `ham-detect` | ` ``ham`` 검색해`, 목록 기호 뒤에서 열린 펜스 안의 `ham으로 해`, 번호 목록 안의 펜스 | `none` | fast |

### 5.3 경계값

| ID | 파일 | 입력 | 기대 | 계층 |
| --- | --- | --- | --- | --- |
| E1 | `ham-detect` | 16,384자 프롬프트 끝의 `ham으로 해`, 16,385자 프롬프트 | 앞은 `natural`, 뒤는 `none/oversize` | fast |
| E2 | `ham-detect` | 2.1.5의 최악 입력 16종 | 각 50 ms 아래 | fast |
| E3 | `ham-tier` | 공백, 작은따옴표, `$`가 든 인자의 명령 줄 직렬화 | 작은따옴표 인용 규칙대로 나오고 같은 입력은 같은 문자열을 낸다. | fast |
| E4 | `ham-tier` | 독립 단위 2개, 합 14분 | `tier == 2` | fast |
| E5 | `ham-tier` | 독립 단위 2개, 합 15분, 한 단위에 `gateArgv` 없음 | `tier == 2`, 사유가 `missingGate` | fast |
| E6 | `ham-tier` | 단위 1개, `writeScope`가 디렉터리 | `tier == 2` | fast |
| E7 | `ham-tier` | Tier 3 조건을 채우지만 `dirtyOverlap`이 한 경로 | `tier == 2` | fast |
| E8 | `ham-router` | 한국어 재고정, 사전검토, `ham` 주입이 한 턴에 겹침 | 합계 4,096 B 이하, 순서가 재고정, 사전검토, `ham` | fast |
| E9 | `ham-plan` | 16,385 B 쿼크, 단위 17개, `..`이 든 경로, `oracleScope`가 `writeScope`와 겹침, `gateArgv`는 있는데 `oracleScope`가 없음 | 각각 검증 오류, 계획 없음 | fast |
| E10 | `setup` | `showThinkingSummaries`가 이미 `true`인 설정으로 `setup` 다음 `uninstall` | 설정 파일의 바이트가 그대로다. | full |
| E11 | `ham-receipt` | `ham_plan` 응답과 `verify_completion` 응답 | 각 2,048 B 이하, 첫 줄이 고정 문법 | fast |
| E12 | `ham-receipt` | 계획 없이 문서 파일만 바뀜 | 원장 방식으로 통과한다. | fast |
| E13 | `ham-tier` | 같은 파일을 쓰는 두 단위가 든 4단위 계획 | `tier == 2`, 사유가 `writeOverlap` | fast |
| E14 | `ham-tier` | `prompt`가 빈 단위의 `toGraphSpec` | `compileGraph`가 받는다. `limits.maxAttempts`가 단위 수의 네 배다. | fast |

### 5.4 장애

| ID | 파일 | 상황 | 기대 | 계층 |
| --- | --- | --- | --- | --- |
| F1 | `host-transport` | 턴 중간에 `<task-notification>` 프롬프트가 온다. 본문에 `ham으로 해`가 있다. | 주입 없음, 턴 시작 스냅숏이 그대로다. | full |
| F2 | `ham-router` | `detectHamTrigger`가 예외를 던지게 한다. | 훅 출력은 `{}`, 종료 코드 0 | fast |
| F3 | `host-transport` | 위조한 `_hstackContext`로 `ham_plan`을 부른다. | 세션 없이 실행하지 않고 한국어 오류를 낸다. | full |
| F4 | `ham-converge` | `V`가 3, 3 | `stop/not_decreasing` | fast |
| F5 | `ham-converge` | 한 단위가 두 라운드 연속 같은 지문. 두 라운드의 출력 해시는 다르다. | 그 단위를 빼고, 남은 것이 없으면 `stop/stuck` | fast |
| F6 | `ham-converge` | 살아 있는 노드에 `held_integration`이 하나 있다. | `stop/terminal_state` | fast |
| F7 | `ham-receipt` | Tier 1 계획인데 코드 파일 3개가 바뀜 | `tier.observed == 2`, 경고 판정 | fast |
| F8 | `ham-receipt` | 계획 범위 밖 경로가 바뀜 | `SCOPE_DRIFT` | fast |
| F9 | `ham-receipt` | 고정한 뒤 오라클 범위의 파일을 고침 | `ORACLE_MUTATED` | fast |
| F10 | `ham-receipt` | `expect: "red"`인데 고정 뒤 실패 기록이 없다. | `NO_RED` | fast |
| F11 | `ham-receipt` | 통과 기록 뒤에 `write` 줄이 있다. | `STALE` | fast |
| F12 | `ham-plan` | 계획이 있는 턴에서 영수증이 반려된 뒤 `verify_completion`을 다시 부른다. 인자에는 통과한 검증 명령만 있다. | 다시 영수증 방식으로 반려된다. | fast |
| F13 | `ham-router` | `ham` 턴에서 안전장치를 지우는 편집 | 서킷브레이커가 그대로 거부한다. | full |
| F14 | `ham-cross-audit` | 부모 환경에 `ANTHROPIC_API_KEY`와 `CLAUDE_PLUGIN_ROOT`가 있음 | 자식 환경에 둘 다 없다. | fast |
| F15 | `ham-cross-audit` | 감사 프로세스 대역이 원본 저장소에 파일을 쓴다. | `ERR_AUDIT_MUTATED`, 같은 호스트 감사로 넘어간다. | fault |
| F16 | `doctor` | 무장 파일 없이 탐침 문구를 프롬프트로 넣는다. | 평범한 프롬프트로 처리된다. | fast |
| F17 | `setup` | `setup` 뒤 사용자가 `showThinkingSummaries`를 `false`로 바꾸고 `uninstall` | 값이 `false`로 남고 보고에 적힌다. | full |
| F18 | `ham-cross-audit` | 감사 프로세스 대역이 시간 제한을 넘긴다. 손자 프로세스가 파이프를 쥐고 있다. | 프로세스 그룹이 죽고 결과는 `error:timeout` | fault |
| F19 | `ham-runs` | 고정 명령 줄에 파이프, `cd`, 환경 변수 접두를 붙인 셸 실행 | `oracle_start` 줄이 없다. | fast |
| F20 | `setup` | 4단계에서 프로세스가 죽은 뒤 `setup`을 다시 실행 | 원장의 3단계 `prev`가 그대로이고 남은 단계만 수행된다. | fault |
| F21 | `ham-plan` | 감사관 역할의 세션에서 `ham_plan`을 부른다. `quark`에 셸 명령 모양의 `gateArgv`가 있다. | 게이트가 거부한다. 어떤 프로세스도 뜨지 않는다. | fast |
| F22 | `ham-plan` | 계획이 있는 턴에서 영수증 계산이 예외를 던진다. | 반려한다. `[완료 검증 생략]`을 내지 않는다. | fast |
| F23 | `ham-runs` | 고정 명령 줄을 백그라운드로 실행한다. | 측정으로 치지 않는다. | fast |
| F24 | `ham-receipt` | `expect: "green"`인데 첫 `write` 줄 전에 통과 기록이 없다. | `NO_BASELINE` | fast |
| F25 | `ham-plan` | 단위를 다시 고정한다. `green` 단위를 쓰기 뒤에 다시 고정한다. | 앞은 그 단위의 실행 기록이 버려진다. 뒤는 `ERR_HAM_REPIN_AFTER_WRITE` | fast |
| F26 | `ham-converge` | Run 상태가 `held`이고 수리 대상이 없다. | `land`를 결정하지 않는다. `stop`이다. | fast |
| F27 | `ham-converge` | `V`가 4, 3, 2, 1 | 네 번째에서 `stop/max_rounds` | fast |
| F28 | `ham-runs` | 같은 오라클의 `oracle_start`가 겹쳐 열린다. | 두 실행 모두 버린다. | fast |

테스트는 75건이다. 정탐 13건, 오탐 20건, 경계값 14건, 장애 28건이다. 셈은 5.1~5.4의 표 행 수와 같다.

## 6. 미확인 사항

| # | 모르는 것 | 설계가 기대는 방식 | 확인 방법 |
| --- | --- | --- | --- |
| 1 | Claude Code 대화형 화면에서 `/ham-mode`가 훅에 닿는 형태. `-p` 실행만 쟀다. | 라우터가 `/ham-mode`와 `/hstack:ham-mode`를 모두 받는다. | D3을 대화형으로 한 번 돌린다. |
| 2 | `agy`의 `lastUserInput`이 슬래시 명령 원문인지 여부 | 기존 라우터가 같은 전제로 `/preflight`를 가른다 (코드: `prompt-router.mjs:31`). | D4 |
| 3 | `agy`의 `systemMessage` 길이 상한 | `hstack` 상한 4,096 B를 지킨다. | 길이를 늘려 가며 D4를 돌린다. |
| 4 | Claude Code에서 실패한 셸 실행이 훅에 오는 형태. 저장소 테스트는 `PostToolUseFailure`와 `error` 필드를 전제한다. `PreToolUse`와 `PostToolUse`를 잇는 식별자가 있는지도 모른다. | 이벤트 이름과 `error` 필드 유무로 성공과 실패를 가른다. 짝은 가장 최근에 열린 `oracle_start`로 잇는다. | L4. 3단계 구현 전에 한다. |
| 5 | `agy --mode plan`과 `--sandbox`가 막는 쓰기의 범위 | 사본 격리와 원본 비교 | F15를 실제 `agy`로 돌린다. |
| 6 | `agy -p --agent hstack-auditor`가 플러그인 에이전트를 가리키는지 여부 | 없음 | `agy agents` 출력을 본다. |
| 7 | 저장소 안 마켓플레이스 파일의 `"source": "./"` 허용 여부 | 2.4.1의 2안 | `claude plugin validate --strict` |
| 8 | Claude Code의 10,000자 상한과 시간 초과 시 출력 폐기 | 공식 문서의 검색 요약만 봤다. 원문과 바이너리 동작은 대조하지 않았다. | L2, 그리고 10,001자 주입으로 D3을 돌린다. |
| 9 | 큰 저장소에서 트리 OID 계산 시간 | 실제 인덱스를 복사해 `stat` 캐시를 살린다. | 파일 10만 개 저장소에서 잰다. |
| 10 | 티어 임계값 (`width 2`, 15분, `f 0.65`, `d 1.2`)과 `maxAttempts` 배수 4가 맞는지 여부 | 초기값. 판정 입력을 감사 기록에 남긴다. | 운영 기록으로 보정한다. |
| 11 | 엔진 전체 흐름에서의 Tier 3 동작. `claim`부터 `land`까지 실행해 보지 않았다. 충돌로 보류된 노드가 워크트리 자리를 쥐고 있어서 수리 노드가 자리를 얻지 못할 수 있다 (독립 검토의 추론). | 2.3.1과 2.3.2는 코드를 읽고 쓴 것이다. | 임시 저장소에서 충돌 단위 4개로 수리 라운드를 한 번 돌린다. |
| 12 | 기존 라우터의 턴 키. 합성 전사에서 새 세션의 첫 두 턴이 같은 키를 받아 두 번째 주입이 빠졌다 (독립 검토의 실측). 실제 호스트 전사에서도 그런지는 모른다. | `ham`은 이 키를 쓰지 않는다. `promptRouteTurns`와 `koreanAnchorTurns`는 이 키를 쓴다. | 실제 세션에서 연속 두 턴의 `autonomy_event` 기록을 본다. |

## 부록 A: 실측 기록

- `agy` 훅 계약. `agy` 1.5.20 실행 파일에 든 훅 문서에서 `PreInvocation`, `PostInvocation`, `PostToolUse`, `Stop` 절을 읽었다. `ephemeralMessage`는 `deprecated`로 표기되어 있고 숨은 시스템 메시지로 변환된다고 적혀 있다.
- Claude 훅 페이로드. 임시 플러그인의 `UserPromptSubmit` 훅이 페이로드를 적고 `decision: block`을 냈다. 프롬프트 3종의 키는 `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `hook_event_name`, `prompt`였다. 세 번 모두 `total_cost_usd`는 0이고 `num_turns`는 0이었다.
- 탐침 시간. 위 탐침을 표준 입력을 닫고 3회 돌렸다. 4,366 ms, 4,668 ms, 4,871 ms였다. `claude plugin list`는 1,124 ms, `agy plugin list --json`은 252 ms였다.
- 훅 지연. 합성 페이로드로 `scripts/hooks/claude.mjs`를 한 번씩 돌렸다. `UserPromptSubmit` 84 ms, `PreToolUse` 70 ms, `Stop` 103 ms였다.
- 주입문 크기. 명시 호출 424 B, 자연어 감지 519 B, `PROMPT_ROUTE_SYSTEM_MESSAGE` 558 B, `KOREAN_THINKING_ANCHOR_MESSAGE` 524 B였다.
- 토크나이저. 프로토타입은 버리는 코드이고 저장소에 넣지 않았다. 5.1과 5.2의 입력이 그 코퍼스를 담고 있다.

## 부록 B: 독립 검토로 바뀐 것

첫 판을 다른 계열의 모델 하나가 코드와 맞대어 검토했다. 지적 10건은 모두 코드나 실행으로 다시 확인한 뒤 받아들였다.

| 지적 | 첫 판 | 2판 |
| --- | --- | --- |
| 오라클 인자가 훅을 거치지 않는 명령 실행 통로다. | MCP 서버가 `measureGate`로 검증 명령을 실행했다. | 서버는 실행하지 않는다. 셸 도구로 실행하고 훅이 적는다 (2.3.3). |
| 계획 인자를 빼면 영수증 방식을 우회한다. | `verify_completion`이 `plan` 인자를 받았다. | 서버가 턴의 계획을 직접 찾는다 (2.3.6). |
| Tier 3은 통과 영수증을 받을 수 없다. | 실패 선행 조건이 관측 티어 2 이상에 걸렸다. | 계획 티어 2에만 건다. Tier 3은 Run 상태로 판정한다 (2.3.5). |
| 실패 집합이 엔진 상태와 맞지 않는다. | `held_integration`을 수리 대상으로 봤고 실패가 남은 Run에서 착륙을 불렀다. | 수리 대상은 두 상태뿐이다. `land`는 `completed`에서만 부른다 (2.3.1, 2.3.2). |
| 스킬을 따르면 Tier 3에 닿지 못한다. | 단위에 `prompt`가 없어 엔진이 거절했다. | `toGraphSpec`이 `prompt`를 채운다. 겹치는 쓰기 범위를 조건에 더했다 (2.2.2, 2.2.3). |
| Claude에서 `ham_plan`이 전부 거부된다. | `mcp-session.mjs`를 변경 목록에서 빠뜨렸다. | 변경 목록에 넣었다 (4.2). |
| 정체 판정과 디스패치 상한이 성립하지 않는다. | 지문에 출력 해시를 썼다. 시도 상한이 없었다. | 지문에서 출력 해시를 뺐다. `maxAttempts`를 적는다 (2.3.2). |
| `measureGate` 입력과 오라클 해시에 빈칸이 있다. | 트리 OID를 64자 해시 자리에 넘겼다. 빈 오라클 범위를 허용했다. | `measureGate`를 쓰지 않는다. 오라클 범위를 필수로 했다 (2.2.2). |
| 라우터 결합 코드가 사전검토를 끈다. | `ham` 단계가 사전검토 평가 앞에서 반환했다. | 반환 지점 다섯 곳을 `finish` 하나로 모았다 (2.1.6). |
| 토크나이저가 놓친 입력이 있다. | 끄는 말, 두 겹 백틱, 목록 안 펜스, 대상 명사가 통과했다. | 조사와 위치 규칙을 좁히고 부정어를 더했다 (2.1.3, 2.1.4). |
