# hstack (v2.0 정예 커널)

[English](README.md)

`hstack` v2.0은 외부 npm 의존성이 없는 순수 Node.js 18+ ESM 기반 이중 호스트(Antigravity CLI + Claude Code) 거버넌스 플러그인입니다. 기존 91개 파일(36,877줄)을 **23개 정예 모듈(3,572줄, 기존 대비 9.7%)** 로 압축하면서도 모든 외부 계약(양 호스트 6대 훅, MCP 3대 도구, Graph CLI 22개 커맨드, HAM 계획·교차감사, Setup/Doctor)과 5대 보안 불변식을 100% 보존했습니다.

## 핵심 아키텍처 (4계층 정예 구조)

| 계층 | 주요 모듈 | 역할 및 핵심 불변식 |
| --- | --- | --- |
| 계층 1 공유 코어 | `scripts/core/io.mjs`, `scripts/core/guard.mjs`, `scripts/governance/constants.mjs`, `scripts/host/host.mjs` | 원자적 `O_NOFOLLOW` I/O, `startTicks`+graveyard 잠금, fail-closed 로컬 FS 가드, 다항식 ReDoS·예약어 차단, SHA-256 1회용 MCP 토큰(`uid`/`0o077`/선행 `unlink`), Fail-Closed Claude 디코더(`origin.kind`·`/compact` 경계), 한국어 가드·카나리아·5D 항상성 |
| 계층 2 거버넌스 | `scripts/governance/fact-ledger.mjs`, `handoff-store.mjs`, `decide-gate.mjs` | 단일 정본 트랜스크립트 원장(`latestPlannerStepIndex` 일치), 세션 시작 첫 토큰 기준선, 200건 캡핑 자동 체크포인트, `R1~R9` 완료 검증 게이트, 위험도 분류·안전장치 약화 탐지 |
| 계층 3 훅·MCP | `prompt-router.mjs`, `pre-tool-use.mjs`, `pre-tool-gate.mjs`, `post-tool-use.mjs`, `post-invocation.mjs`, `stop.mjs`, `hooks/claude.mjs`, `mcp/server.mjs` | 구문 의도 기반 선제 오프로딩, `/compact` 즉시 리셋, 스래싱 턴 지속적 격리 위임 강제(재시도 및 쓰기 셸 차단, 활성 서브에이전트 면제), 체크포인트 선저장 후 문구 분기, 호스트별 도구명 치환(`Agent`/`Bash`), `verify_completion`·`manage_handoff`·`ham_plan` |
| 계층 4 HAM·Graph·Setup | `scripts/ham/plan.mjs`, `cross-audit.mjs`, `scripts/graph/cli.mjs`, `reducer.mjs`, `host-bridge.mjs`, `scripts/setup.mjs` | `ham_plan`(`plan`/`pin`/`converge`, `HSTACK-RECEIPT v1`), 무데몬 Graph CLI 22개 커맨드(종료코드 `0/1/49/64/65/69/70`, WAL+CAS, 결정적 `factDigest`), `setup`/`doctor`(`D1~D11`+`--live` `L1~L4`)/`uninstall` 및 양 호스트 동기화 |

## 무인 자율 컨텍스트 제어

사용자에게 `/compact`나 세션 교체를 요구하지 않습니다.

1. **단일 스냅샷 토큰 회계**: `input + cacheCreation + cacheRead` 유효 컨텍스트와 세션 시작 첫 플래너 토큰 대비 동적 증가량(`dynamicContextTokens`), 비캐시 입력(`input + cacheCreation`)을 연속 추적하고 `/compact` 경계 행을 감지하면 즉시 리셋합니다.
2. **선저장 자동 체크포인트**: 문맥 부하·스래싱·게이트 경고 시 `auto-checkpoint.json`을 `dirtyFiles` 200건 캡핑으로 먼저 디스크에 저장하고, 실제 저장에 성공한 경우에만 갱신 문구를 출력합니다. 심볼릭 링크·손상 JSON·타 워크스페이스 키는 모두 fail-closed로 거부합니다.
3. **선제 오프로딩 & 지속 강제 위임**: 고토큰 복합 작업은 `PreInvocation`에서 `research`/`hstack-worker` 위임을 안내하며, 스래싱이 확정된 턴에는 작업자 호출 기록이 생길 때까지 모든 비면제 쓰기 도구 재시도와 쓰기 셸(`sed -i`, heredoc 등)을 지속 `deny`합니다.

## 설치, 진단 및 테스트

```sh
# 양 호스트(Antigravity + Claude Code 캐시) 동기화 설치
node scripts/setup.mjs setup

# 정적 진단(D1~D11) + 실프로세스 종단 진단(L1~L4)
node scripts/setup.mjs doctor --live

# 3계층 정예 행동 테스트 (fast / full / fault)
node test/tiers.mjs fast
node test/tiers.mjs full
node test/tiers.mjs fault
```
