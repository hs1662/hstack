# hstack

[English](README.md)

## 1. 개요

`hstack`은 Antigravity CLI와 Claude Code 양쪽에서 작동하는 한국어 기반 거버넌스 플러그인이다. 실제 코드와 실행 기록을 대조해 완료 보고를 검증하고, 고위험 변경 전후의 검토와 무인 문맥 제어, 호스트 간 인수인계, `ham-mode` 계획을 한 체계로 묶는다. 프로덕션 코드는 Node.js 18+ ESM 기반의 `scripts/`로 구성되며 외부 npm 의존성은 0개다.

## 2. 구성 요소

| 구분 | 개수 | 경로와 내용 |
| --- | --- | --- |
| 규칙 | 1 | `rules/AGENTS.md` (한국어 사고·화면 표시·응답 및 완료 검증 규칙) |
| 훅 이벤트 | Antigravity 4종 / Claude Code 4종 | Antigravity `hooks.json`(`PreInvocation`, `PreToolUse`, `PostInvocation`, `Stop`), Claude Code `.claude-plugin/hooks.json`(`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`) |
| MCP 도구 | 2 | `scripts/mcp/server.mjs` (`verify_completion`, `manage_handoff`) |
| 에이전트 | 3 | `hstack-auditor`(읽기 전용 독립 감사), `hstack-challenger`(적대적 사전 검토), `hstack-worker`(격리 작업자) |
| 스킬 | 2 | `skills/preflight/SKILL.md`, `skills/handoff/SKILL.md` |

## 3. 한 턴의 작동 흐름

```mermaid
flowchart TD
    A["턴 시작 (PreInvocation / UserPromptSubmit): 작업 트리 기준선 기록"] --> B["PreToolUse 게이트: 검증 트리 스냅샷 기록 및 서킷브레이커"]
    B --> C["도구 실행 (PostToolUse 훅 미등록)"]
    C --> D["PostInvocation: 한국어 응답 점검"]
    D --> E["Stop 훅 및 verify_completion: 검증 트리 영수증 대조·3회 상한 차단"]
```

## 3.1 턴 시작 기준선·Stop 판정·영수증 결속 및 알려진 한계

- **턴 시작 기준선**: Antigravity는 `PreInvocation`(`invocationNum === 0`)에서 마지막 `USER_INPUT`의 `step_index`가 바뀔 때 기준선을 교체한다. Claude Code는 `<task-notification>`으로 시작하지 않는 `UserPromptSubmit`마다 기준선을 교체한다.
- **영수증 결속**: `PreToolUse`는 검증 셸 명령에 대해 실제 `conversationId`와 Claude `toolUseId` 또는 Antigravity `stepIdx` 키로 작업 트리 지문을 기록한다. `verify_completion`은 현재 트리가 마지막 통과 검증 기록 트리와 같을 때만 영수증을 발급하고, 다르면 `R6`으로 반려한다.
- **Stop 판정**: Antigravity 워커 Stop도 루트 기준선 대비로 판정한다(기준선을 지우거나 3회 상한을 올리지 않음). 비유휴 Stop(`fullyIdle: false` 또는 실행 중 백그라운드 작업)에서 상한에 닿으면 기준선을 유지한 채 차단 횟수만 0으로 되돌리고 경고하며, 유휴 상태에서 3회 차단 뒤 4번째에 경고와 함께 해제하면서 기준선을 지운다. 대화별 `git-objects` 디렉터리는 기준선 삭제·교체 시 함께 정리된다.
- **알려진 한계**:
  - 헤드리스 `--json-schema` 실행은 게이트되지 않는다.
  - 서브모듈 내부 변경은 감지되지 않는다.
  - 테스트가 추적 파일을 바꾸면 영수증이 거부된다.
  - 버려진 대화의 `git-objects/<sha>/`는 다음 턴 시작 전까지 남는다.
  - 워커 Stop도 루트 기준선 대비로 판정한다. 워커가 미검증 상태로 끝내려 하면 차단된다.
  - Antigravity 부모는 워커 완료를 자동 인정하지 않는다. 부모가 직접 `verify_completion`으로 마감하려면 수정 파일을 읽은 근거가 필요하다. 워커가 현재 트리에 영수증을 받으면 부모 검증은 필요 없다.

## 4. 스킬 3개의 역할과 상호 관계

1. `preflight`는 설계나 리팩터링에 들어가기 전에 유도 전제를 제거하고 `hstack-challenger` 반론과 사용자 표결로 구현 방향을 제동한다.
2. `ham-mode`는 수정이 확정된 작업을 쿼크로 분해해 티어(`T1`, `T2`, `T3`)를 정하고 쓰기 단위별 검증, 범위 감사, 수렴 판정을 끝까지 실행한다.
3. `handoff`는 의도적인 작업 중단이나 다른 호스트·linked worktree·격리 작업자로의 인계 시 검증된 사실과 남은 작업을 `~/.hstack/handoffs/<workspaceKey>`에 저장하고 복원한다.

## 5. 무인 자율 컨텍스트 제어

단일 세션 안에서 문맥이 커져도 사용자에게 수동 압축이나 세션 교체를 요구하지 않는다.

1. **단일 스냅샷 토큰 회계**는 `input + cacheCreation + cacheRead` 유효 컨텍스트와 세션 첫 플래너 토큰 대비 동적 증가량(`dynamicContextTokens`), 비캐시 입력(`input + cacheCreation`)을 추적하고 `/compact` 경계 행을 감지하면 즉시 리셋한다.
2. **선저장 자동 체크포인트**는 문맥 부하, 스래싱, 게이트 경고 시 `auto-checkpoint.json`을 `dirtyFiles` 200건 캡핑으로 먼저 디스크에 저장하고 실제 저장에 성공한 경우에만 갱신 안내를 출력한다. 심볼릭 링크, 손상 JSON, 타 워크스페이스 키는 fail-closed로 거부한다.
3. **선제 오프로딩 및 지속 강제 위임**은 고부하 복합 작업 프롬프트에 `research` 또는 `hstack-worker` 위임을 먼저 주입하고, 스래싱이 확정된 턴에서는 격리 작업자 호출 기록이 생길 때까지 비면제 쓰기 도구와 쓰기 셸 명령을 차단한다.

## 6. 용어집

| 용어 | 뜻 | 정본 위치 |
| --- | --- | --- |
| 완료 검증 게이트 | `verify_completion` MCP 도구와 Stop 훅이 보고와 실제 기록을 대조하는 장치 | `scripts/governance/decide-gate.mjs`, `scripts/stop.mjs` |
| 독립 감사 | `hstack-auditor`가 고위험(TIER_0·TIER_1) 변경을 읽기 전용으로 검토하는 절차 | `agents/hstack-auditor.md` |
| 사전 검토 | `hstack-challenger`가 수정 전에 설계 전제를 반증하는 절차 | `skills/preflight/SKILL.md` |
| 서킷브레이커 | 안전장치 제거 편집과 재설계 권고 뒤 편집을 막는 PreToolUse 차단 | `scripts/pre-tool-gate.mjs` |
| 격리 작업자 | 인수인계서만 받아 구현·검증하는 `hstack-worker` | `agents/hstack-worker.md` |
| 핸드오프 스냅샷 | `~/.hstack/handoffs/<workspaceKey>`에 저장하는 명시적 인수인계 기록 | `scripts/governance/handoff-store.mjs` |
| 자동 체크포인트 | 훅이 사용자 개입 없이 갱신하는 `auto-checkpoint.json` | 같은 파일 |
| 선제 오프로딩 | 고부하 복합 작업 프롬프트에 격리 위임 지시를 넣는 동작 | `scripts/prompt-router.mjs` |
| 강제 위임 | 스래싱이 확정된 턴에서 직접 쓰기를 막고 격리 작업자 위임을 요구하는 동작 | `scripts/pre-tool-gate.mjs` |
| 쿼크 | `ham_plan`에 넘기는 목표·제약·전제·쓰기 단위 묶음 | `scripts/ham/plan.mjs` |
| 쓰기 단위 | 쿼크 안에서 `writeScope`로 범위를 정한 작업 하나 | 같은 파일 |
| 티어 | `decideTier`가 정하는 T1·T2·T3 실행 수준 | 같은 파일 |

## 7. 설치, 진단, 테스트

```sh
# 양 호스트(Antigravity + Claude Code 캐시) 동기화 설치
node scripts/setup.mjs setup

# 정적 진단(D1~D11) + 실프로세스 종단 진단(L1~L4)
node scripts/setup.mjs doctor --live

# 3계층 테스트 (fast / full / fault)
node test/tiers.mjs fast
node test/tiers.mjs full
node test/tiers.mjs fault
```
