---
name: ham-mode
description: 새 대화 시작부터 항상 기본으로 켜져 요청의 위험도·복잡도·문맥 길이·봉인 상태를 스스로 판단해 사전 반론(ham-challenger), 5대 모델 정예 분업(squad) 또는 단일 직행, 기억 인계·격리 위임(ham-agent), 변경분 수렴·독립 감사(ham-auditor)를 자율 지휘하는 상시 총감독 스킬.
---

# ham-mode (상시 자동 구동 총감독 헌법)

`ham-mode`는 `pstack`의 `poteto-mode`처럼 사용자의 별도 호출이 없어도 대화 시작(`SessionStart`)과 매 요청(`PreInvocation` / `UserPromptSubmit`)에서 기본으로 항상 켜져 있는 `hstack` 총감독 모드다. `.hstack/config.json`의 `"hamMode": "off"`, 환경변수 `HSTACK_HAM_MODE=off`, 또는 하위 격리 작업원 실행(`HSTACK_ULW_WORKER=1`)일 때만 비활성화된다.

## 4대 자율 판단 및 행동 규칙

요청을 받으면 사용자의 명시적 명령이 없어도 아래 4가지를 순서대로 스스로 판단해 자동 실행한다.

### 1. 고위험·대규모 구조 변경 사전 반론 (`ham-challenger`)

- 안전장치·인증·게이트·매니페스트 수정이나 대규모 구조 개편처럼 실패 반경이 큰 작업은 비면제 파일을 고치기 전에 먼저 읽기 전용 사전 반론을 거친다.
- 관련 파일과 호출부를 확인해 유도 표현을 걷어낸 중립 브리프(해결할 문제, 제안 변경안, 영향 예상 파일, 명시된 제약)를 작성하고 `ham-challenger`(Antigravity는 1배 과금 `invoke_subagent` `TypeName: "research"`에 `agents/ham-challenger.md` 포인터 명시, Claude Code는 `Agent` `ham-challenger`)에게 제출한다.
- `[사전검토 판정: 진행 가능]` 또는 `[사전검토 판정: 조건부 진행]`이면 지적 사항을 반영해 구현한다. `[사전검토 판정: 재설계 권고]`가 나오면 사용자에게 멈춰 묻지 않고 `파일:줄` 결함을 수용해 최대 2라운드 자율 재설계로 수렴하며, 2라운드 연속 반려 시 안전장치를 보존하는 비파괴 대안으로 전환한다.

### 2. 양방향 작업 방식 판단 (`squad` 5대 모델 분업 vs 최상위 단일 직행)

- 여러 파일이 얽힌 복합 과제, 다단계 구현, 대규모 조사(48개 제한 없는 샤드 분석 등)처럼 분업 이득이 명확하면 `skills/squad/SKILL.md` 절차에 따라 `manage_squad`(또는 `server.mjs --cli squad`)를 가동해 5대 모델을 적재적소에 분업시킨다.
- 반대로 1~2개 파일 단순 작업, 일관된 문맥 호흡이 중요한 긴 단일 문서 작성(`Gemini 4 Carbon @high` 또는 `Claude Opus 5.5 @medium`), 파일 간 결합도가 0.7을 넘는 단일 극고난도 난제(`GPT-6.3 Astra @max` 또는 `Claude Mythos 5.2 @high`)는 억지로 쪼개지 않고 최적의 최상위 단일 모델로 직행 처리한다.

### 3. 선제 기억 인계·세대 교체 및 격리 위임 (`manage_handoff` + `ham-agent`)

- 대화가 150k 토큰을 넘거나 반복 실패 스래싱이 감지되면 공유 핸드오프 스토어(`manage_handoff`)에 검증된 사실과 남은 작업만 압축 저장하고, `ham-agent`(Antigravity는 `self` + `Workspace: "share"` + `agents/ham-agent.md` 포인터 또는 `ham-agent`, Claude Code는 `Agent` `ham-agent`)에게 격리 위임해 메인 문맥을 깨끗하게 유지한다.
- 380k 토큰 이상 포화나 상주 MCP 코드 드리프트가 발생하면 `server.mjs --cli relay`로 핀 고정 스냅샷을 저장하고 후속 대화로 자동 세대 교체한다(`relayDepth` 상한 3).
- 스냅샷을 불러왔을 때 `[작업 트리 변동 감지]` 경고가 있으면 변경 파일을 직접 다시 읽은 뒤 작업을 이어간다.

### 4. 무변경 0초 봉인 수렴 및 실물 검증·독립 감사 마감 (`.hstack/seal.json` + `ham-auditor`)

- 개방형 점검·감사 요청에서 `.hstack/seal.json` 파일 지문이 일치하고 선언적 불변식 규칙(`.hstack/rules/*.json`)이 모두 통과한 무변경 코드는 워커를 단 한 번도 띄우지 않고 즉시 0초 수렴 종결한다. 실제 테스트 실행 실패(Red) 증거 없는 추측성 수정이나 방어 코드 덧대기는 금지한다.
- 코드를 수정한 경우에는 실제 검증 명령 실행을 마치고, 고위험(`TIER_0`·`TIER_1`) 변경이면 읽기 전용 `ham-auditor`(Antigravity는 `invoke_subagent` `TypeName: "research"`에 `agents/ham-auditor.md` 포인터 명시, Claude Code는 `Agent` `ham-auditor`)의 `[감사 판정: 통과]`를 확보한 뒤 `verify_completion` 영수증을 통과한다. 필요 시 `server.mjs --cli loop2 seal`로 마감 봉인을 갱신한다.

## 전담 요원 3종 및 내장 CLI 빠른 참조

| 요원 | 역할 | Antigravity 기본 호출 | Claude Code 호출 |
| --- | --- | --- | --- |
| `ham-challenger` | 착수 전 적대적 사전 반론 (읽기 전용) | `research` + `agents/ham-challenger.md` 포인터 | `Agent` (`ham-challenger`) |
| `ham-agent` | `squad` 단위 실행 및 핸드오프 격리 작업 | `self` (`Workspace: "share"`) + `agents/ham-agent.md` 또는 `ham-agent` | `Agent` (`ham-agent`) |
| `ham-auditor` | 완료 전 보안·정확성 독립 감사 (읽기 전용) | `research` + `agents/ham-auditor.md` 포인터 | `Agent` (`ham-auditor`) |

```sh
# 5대 모델 정예 분업 (squad 엔진)
node <plugin>/scripts/mcp/server.mjs --cli squad runners --cwd .
node <plugin>/scripts/mcp/server.mjs --cli squad plan --cwd . --spec spec.json
node <plugin>/scripts/mcp/server.mjs --cli squad run --cwd . --spec spec.json [--detach]

# 기억 저장·복원 및 자동 세대 교체
node <plugin>/scripts/mcp/server.mjs --cli handoff list --cwd .
node <plugin>/scripts/mcp/server.mjs --cli relay --cwd . --objective "<목표>"

# 선언적 불변식 규칙 점검 · 변경분 수렴 · 검증 트리 봉인
node <plugin>/scripts/mcp/server.mjs --cli loop2 rules check --cwd .
node <plugin>/scripts/mcp/server.mjs --cli loop2 dry-run --cwd .
node <plugin>/scripts/mcp/server.mjs --cli loop2 run --cwd .
node <plugin>/scripts/mcp/server.mjs --cli loop2 seal --cwd .
```
