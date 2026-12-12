---
name: squad
description: 5대 모델(GPT-6.3 Astra, Claude Mythos 5.2, Claude Opus 5.5, Gemini 4 Carbon, Gemini 4 Neon)과 4대 실행 통로(Codex, Claude Code, Pi, Antigravity)를 외부 독립 작업방·실물 검문·타사 교차 검수로 지휘하는 정예 합동 분업 스킬. ham-mode가 큰일에서 자동 호출하며 /squad로 수동 강제 호출도 지원한다.
---

# squad (5대 모델 정예 합동 분업 스킬)

`squad`는 여러 파일이 얽힌 복합 구현과 대규모 조사를 5대 프론티어 모델에 파레토 최적으로 분배하고, 외부 독립 작업방 격리·실물 검문·타사 교차 검수·단일 직렬 합류까지 일괄 완수하는 정예 분업 엔진이다. 평소에는 상시 구동되는 `ham-mode`가 복합 과제에서 자동으로 호출하며, 사용자가 `/squad`(또는 `/hstack:squad`, `"squad로 해 줘"`)로 직접 수동 강제 호출할 수도 있다.

## 1. 5대 모델 파레토 최적 배정 및 4대 실행 통로

| 모델 (공식 ID) | 기본 실행 통로 | 허용 추론 강도 | 핵심 담당 영역 및 우회 규칙 |
| --- | --- | --- | --- |
| **GPT-6.3 Astra** (`gpt-6.3-astra`) | `Codex` (예비 `Pi`) | `high`, `xhigh`, `max` | 테스트·실행으로 검증되는 최난도 코딩·대규모 마이그레이션·포렌식(`max`), 이종 계열 정밀 리뷰(`review-deep`, `xhigh`). 저강도(`low`/`medium`) 급락 배제, 272K 초과 장문 할증 시 Gemini 4로 우회, 보안·저수준 필터 오탐 시 `Claude Mythos 5.2 @high` 즉시 우회 |
| **Claude Mythos 5.2** (`claude-mythos-5-2`) | `Claude Code` (예비 `Pi`) | `high`, 극한 `max` | 복합 아키텍처 설계(`architect`), 보안·저수준 안전 필터 오탐 없는 전문 분석, 레거시 미세 패치. 점수 증가 0.0점인 `xhigh` 배제 및 주간 50% 구독 한도 보호 |
| **Claude Opus 5.5** (`claude-opus-5-5`) | `Claude Code` (예비 `Pi`, `Antigravity`) | `low`, `medium`, 기밀 `high` | 범용 다중 파일 구현(`unspecified-high`, `medium`), UI·시각 엔지니어링(`visual-engineering`), 자연스러운 한국어 창작·산문(`artistry`). 10만 토큰 사고 폭증을 부르는 `max` 배제 |
| **Gemini 4 Carbon** (`gemini-4-carbon`) | `Pi` 또는 `Antigravity` | `high` 전용 | 최저 환각률(4.2%~11.4%) 다중 근거 최종 종합(`synthesize`), 오피스·PDF 1M 네이티브 독해, 격식·학술 장문 보고서(`writing`), 장기 난제(`deep-work`). 노드 경계 불변 전환 준수 |
| **Gemini 4 Neon** (`gemini-4-neon`) | `Pi` 또는 `Antigravity` | `low`, `medium`, `high` | 일상 심층 코딩 80%(`deep`, `high`), 1M 광역 코드 리뷰(`review-wide`, `high`), 실무 문서·조사(`unspecified-low`, `medium`), 최저 비용 초고속 탐색·대량 병렬(`quick`/`swarm`, `low`). 4단 단조 승격 사다리 1~2단계 담당 |

- **4단 단조 승격 사다리**: `gemini-4-neon:low` -> `gemini-4-neon:medium` -> `claude-opus-5-5:medium` -> `gpt-6.3-astra:max`.
- **기밀 모드**: 민감 사내 자료 처리 시 Google 무료·구독 경로를 제외하고 비Google 3모델(`claude-opus-5-5`, `claude-mythos-5-2`, `gpt-6.3-astra`)로 자동 축소한다.

## 2. pstack 설정표·스킬 지침 자동 주입 및 작업원 격리

- 모든 `ham-agent` 작업원 지시서 첫 줄에 `poteto-mode/worker.md` 열람 지시, 역할별 `pstack` 스킬 포인터(`architect`, `interrogate`, `blast-radius`, `deslop`, `unslop` 등), 모델별 약점 보정 가드레일을 자동 주입한다.
- 외부 실행기 구동 환경에서는 부모 훅 변수를 정화하고 `HSTACK_ULW_WORKER=1`, `HSTACK_HAM_MODE=off`, `PSTACK_SESSION_HOOK=off`를 자동 설정해 작업원 내부의 재귀 분업을 원천 차단한다.

## 3. 외부 옆자리 작업방 · 실시간 출발선 · 단일 직렬 합류

- **배타 수정 구역 사전 검증**: 동시 실행 쓰기 노드끼리 수정 범위(`writeScope`)가 겹치면 Glob 곱 오토마타로 최단 반례 경로를 찾아 실행 전 차단한다. 병렬 폭이 4를 넘으면 4대 병렬화 근거를 필수 검증하고 다대다 연결 사이에는 중간 취합 노드를 자동 삽입한다.
- **외부 옆자리 독립 임시 작업방**: 저장소 바깥 경로(`../<repo>.hstack-wt/<runId>/<nodeId>`)에 독립 작업방을 생성한다. 범위 밖 수정은 자동 폐기하며 정리 직전 모든 요약과 기록을 중앙 보관 폴더로 회수한다.
- **실시간 출발선 배경 구동**: 정적 웨이브 장벽 없이 선행 노드가 끝나는 즉시 후행 노드를 출발시킨다. 실행기별 동시성 상한과 `genius-harness quota --json` 잔여 사용량을 연동하며 `start_detached`(`--detach`)로 배경에서 끝까지 실행한다.
- **단일 직렬 합류 창구**: 모든 완료 브랜치는 단일 직렬 큐에서 인메모리 `git merge-tree`와 최종 검증을 통과한 뒤에만 메인 브랜치에 반영한다.

## 4. 실물 검문 · 타사 교차 검수 · 새 출발 복구

- **기준선 대조 & `genius-harness` 눈속임 차단**: 착수 전 기존 실패 기준선을 기록해 기존 오류와 신규 회귀를 분리한다. 작업자의 완료 주장은 불신하고 `genius-harness verify`(트리 불변 확인 Exit 86, `.skip`/`.only` 눈속임 차단, RevertProof 대조, 오염 시 즉시 원복)로 실물 검증한다.
- **타사 모델 교차 검수**: 구현 모델과 다른 회사 계열(`GPT-6.3 Astra @xhigh` 정밀 검수 + `Gemini 4 Neon @high` 광역 검수)이 교차 심사하며 의견 충돌 시 최대 2라운드 근거 대조로 자율 판정한다.
- **새 출발 복구 (Clean-Slate Discard)**: 동일 오류 2회 반복, 앞뒤 진동(A->B->A), 눈속임, 범위 이탈 시 오염된 작업방을 폐기하고 초기 깨끗한 상태에서 원래 목표, 500자 핵심 원인, 금지 경로만 전달해 4단 승격과 결합해 재시도한다.

## 5. 부분 재실행 · 2단계 무손실 요약 · 작업 흐름 보관함

- **부분 재실행(`retry` / `amend`)**: 머클 지문 대조로 변경 노드와 영향받는 후속 노드만 다시 실행하고 이미 완료된 노드는 보존한다.
- **2단계 무손실 대량 요약**: 48개 제한 없는 대규모 조사 샤드는 인용 스팬(`파일:시작줄-끝줄`) 실재 검증 후 1단계 `Gemini 4 Neon @high` 중간 묶음 요약, 2단계 `Gemini 4 Carbon @high` 최종 종합으로 누락 없이 취합한다.
- **작업 흐름 보관함(`library`)**: 자주 쓰는 작업 그래프를 이름으로 저장하고 변수 치환(`{{var}}`) 및 키 회전(`--suffix`)으로 반복 실행한다.

## 6. MCP 및 CLI 호출 방법

- **MCP 도구**: `manage_squad` (Antigravity: `mcp_hstack_gate_manage_squad`, Claude Code: `mcp__plugin_hstack_gate__manage_squad`, 하위 호환 별칭 `manage_ulw` 동일 지원)
  - 지원 액션: `runners`, `plan`, `start_detached`, `status`, `verify_citations`, `library_save`, `library_load`, `library_list`, `library_delete`
- **CLI 실행** (`--cli squad` 기본, `--cli ham` 및 `--cli ulw` 별칭 동일 지원):

```sh
# 1. 4대 실행기 · 5대 모델 · genius-harness · pstack 시트 준비 상태 및 잔여 쿼터 점검
node <plugin>/scripts/mcp/server.mjs --cli squad runners --cwd .

# 2. 양방향 방식 판단 · 배타 구역 검증 · 5대 모델 배정 사전 계획 확인
node <plugin>/scripts/mcp/server.mjs --cli squad plan --cwd . --spec spec.json

# 3. 정예 분업 그래프 실행 (배경 연속 구동은 --detach 추가)
node <plugin>/scripts/mcp/server.mjs --cli squad run --cwd . --spec spec.json [--detach]

# 4. 상태 조회 · 실패 부분 재실행(retry) · 변경분 재실행(amend)
node <plugin>/scripts/mcp/server.mjs --cli squad status --cwd . --run-id <runId>
node <plugin>/scripts/mcp/server.mjs --cli squad retry --cwd . --run-id <runId>
node <plugin>/scripts/mcp/server.mjs --cli squad amend --cwd . --run-id <runId> --spec updated.json

# 5. 48개 제한 없는 2단계 무손실 요약 + 인용 실재 검증
node <plugin>/scripts/mcp/server.mjs --cli squad synthesize --cwd . --spec shards.json

# 6. 작업 흐름 보관함 저장 · 목록 · 변수 치환 로드 · 삭제
node <plugin>/scripts/mcp/server.mjs --cli squad library save --cwd . --name nightly-audit --spec template.json
node <plugin>/scripts/mcp/server.mjs --cli squad library list --cwd .
node <plugin>/scripts/mcp/server.mjs --cli squad library load --cwd . --name nightly-audit --var module=auth
node <plugin>/scripts/mcp/server.mjs --cli squad library delete --cwd . --name nightly-audit
```
