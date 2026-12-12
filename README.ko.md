# hstack

[English](README.md)

## 개요

`hstack`은 Antigravity CLI와 Claude Code 양쪽에서 작동하는 외부 의존성 0개의 한국어 기반 거버넌스 플러그인(Node.js 18+ ESM)이다. 실제 파일·명령 원장과 완료 보고를 대조하고, 검증 시점 `git write-tree` 지문을 영수증에 결속하며, 고위험 편집 사전 검토·독립 감사·호스트 간 핸드오프·`.hstack/seal.json`(Tree-Hash Epoch Seal) 무변경 즉시 수렴을 한 체계로 통합한다.

## 아키텍처

| 계층 | 경로 | 역할 |
| --- | --- | --- |
| 코어 | `scripts/core/{io,guard}.mjs`, `scripts/host/host.mjs` | 원자 I/O, 심링크·잠금 방어, 비동기 프로세스 그룹 실행기, 한국어 사고-담화 브리지(찰떡 의도 복원·상황별 답변 그릇 설계·인간 문체 및 4대 형식 감지기 `proseMode`), 양 호스트 정규화 및 1회용 MCP 토큰 |
| 거버넌스 | `scripts/governance/{constants,fact-ledger,tree-receipt,decide-gate,handoff-store,native-harness}.mjs` | 쉘 명령 분류기, 증분 트랜스크립트 원장, 작업 트리 지문·GC, R1~R9 게이트, 공유 핸드오프 스토어, `genius-harness` 브리지(1-hop 고속 RevertProof 축소·동적 타임아웃) |
| 훅 & 서버 | `scripts/{session-start,prompt-router,pre-tool-use,pre-tool-gate,post-invocation,stop,setup}.mjs`, `scripts/hooks/claude.mjs`, `scripts/mcp/server.mjs` | Antigravity 5종·Claude Code 4종 훅(상시 `ham-mode` 총감독 자동 구동, 읽기 전용 워커 readonly 셸 허용), MCP `verify_completion`·`manage_handoff`·`manage_squad`(하위 호환 `manage_ulw`), CLI `verify|relay|gc|handoff|loop2|squad|ham|ulw` |
| 수렴 엔진 | `scripts/loop2/{scope,evaluator,runner}.mjs`, `.hstack/rules/*.json`, `.hstack/seal.json` | Tree-Hash Epoch Seal(무변경 시 워커 0회 즉시 `converged`), 선언적 불변식 규칙, 비동기 Shadow Worktree 검증 (`ham-mode` 내장 자동 구동) |
| 정예 분업 엔진 | `scripts/ulw/{router,worktree,runners,library,engine}.mjs`, `skills/squad/SKILL.md` | 5대 모델 파레토 최적 배정, 4대 실행기(Codex·Claude Code·Pi·Antigravity) 격리 구동, 양방향 판단기, Glob 곱 오토마타 배타 구역, 외부 옆자리 작업방 및 단일 직렬 합류 창구, `genius-harness` 실물 검문·새 출발 복구·타사 교차 검수·2단계 무손실 요약·보관함 |
| 에이전트 & 스킬 | `agents/`, `.claude-plugin/agents/`, `skills/{ham-mode,squad}/SKILL.md`, `rules/AGENTS.md` | 상시 총감독 `ham-mode`와 정예 분업 `squad` 2종 스킬, 읽기 전용 `ham-auditor`·`ham-challenger`(Antigravity 1배 과금 `research` 포인터), 통합 격리 실행 `ham-agent` |

## 실행 방법

```sh
# 양 호스트(Antigravity + Claude Code 캐시) 동기화 설치
node scripts/setup.mjs setup

# 정적 진단(D1~D12) + 실프로세스 종단 진단(L1~L5) + 네이티브·ULW 닥터
node scripts/setup.mjs doctor --live

# 5대 모델 정예 합동 분업 엔진(squad) 실행기·모델 배정 점검 및 그래프 실행 (--cli ham, --cli ulw 별칭 동일 지원)
node scripts/mcp/server.mjs --cli squad runners --cwd .
node scripts/mcp/server.mjs --cli squad plan --cwd . --spec spec.json

# 선언적 불변식 규칙 검사 · 검증 트리 봉인 · 수렴 점검
node scripts/mcp/server.mjs --cli loop2 rules check --cwd .
node scripts/mcp/server.mjs --cli loop2 seal --cwd .
node scripts/mcp/server.mjs --cli loop2 run --cwd .

# 고밀도 불변식·속성 퍼저·장애 주입 테스트
node test/tiers.mjs fast && node test/tiers.mjs full && node test/tiers.mjs fault
```

## 상시 모드 및 문체 설정 (`.hstack/config.json`)

- `"hamMode": "on"` (기본값): 새 대화 시작(`SessionStart`)과 매 요청에서 `ham-mode` 총감독이 자동으로 켜져 사전 반론(`ham-challenger`), `squad` 5대 모델 분업 또는 단일 직행, 기억 인계(`ham-agent`), 봉인 점검·독립 감사(`ham-auditor`)를 스스로 지휘한다. `"off"` 또는 `HSTACK_HAM_MODE=off`로 끌 수 있다.
- `"proseMode": "advisory"` (기본값): 일상 대화 속도를 해치지 않고 `PostInvocation`/Claude `Stop`을 통해 기계 문체·조판 특수기호·직역 어휘·미요청 기술 용어 이탈 시 다음 답변부터 즉시 교정하도록 안내한다.
- `"proseMode": "strict"` (또는 `HSTACK_PROSE_MODE=strict`, 대화 중 "AI 티 없이 사람이 쓴 것처럼 다듬어 줘" 요청): 코드 완료 검증이 모두 끝난 뒤 결정적 기계 지문이 감지되면 턴당 최대 1회만 국소 재작성을 유도한다.
- `"proseMode": "off"`: 문체 점검을 비활성화한다.
