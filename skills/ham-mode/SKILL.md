---
name: ham-mode
description: 프롬프트 한 마디로 쿼크를 세우고 티어에 따라 구현, 검증, 수렴 판정을 끝까지 수행한다. `/ham-mode`와 `ham으로 해` 요청에 쓴다.
---

# ham-mode

요청 한 턴을 쿼크로 분해해 티어를 정하고 쓰기 단위별 구현, 검증, 범위 감사, 수렴 판정을 끝까지 실행한다.

## 언제 쓰는가

코드 파일을 수정하는 단일 또는 다중 쓰기 단위 작업에서 쓴다. 파일을 바꾸지 않는 질문이나 설명 요청이면 이 절차를 멈추고 평소처럼 답한다. 문서와 자산만 바꾸는 작업은 `ham_plan` 없이 바로 처리한다.

## 호출법

슬래시 명령 `/ham-mode`, `/hstack:ham-mode` 또는 자연어 `ham으로 해`로 시작한다. Antigravity는 `mcp_hstack_gate_ham_plan`과 `invoke_subagent`(`hstack-worker`), Claude Code는 `mcp__plugin_hstack_gate__ham_plan`과 `Agent`(`hstack-worker`)를 쓴다. `ham_plan`을 호출한 턴은 강제 위임 차단에서 면제되고 PostInvocation 훅이 `[HSTACK-RECEIPT v1]` 줄을 남긴다.

## 절차

1. `goal`, `constraints`, `assumptions`, `units`(`writeScope`, `dependsOn`, `gateArgv`, `oracleScope`, `expect`)로 쿼크를 채워 `ham_plan({ action: "plan", quark })`를 호출한다. 응답의 `runId`, `tier`, `digest`, `units`를 확인하고 각 단위의 `gateArgv`를 그대로 셸로 실행한다.
2. `T1`은 구현과 검증 실행 뒤 완료 검증 게이트를 통과한다.
3. `T2`는 `ham_plan({ action: "pin" })`으로 `gateArgv`가 있는 단위의 오라클 정의를 고정하고 `green` 통과 또는 `red` 실패를 확인한 뒤 구현과 재검증을 마친다.
4. `T3`은 `parseQuark`가 `writeScope` 비충돌과 비순환을 검증한 쓰기 단위마다 격리 작업자에게 위임한다. 작업자가 끝날 때마다 `node <plugin>/scripts/ham/cross-audit.mjs <저장소>`로 범위 위반을 확인한 뒤 `ham_plan({ action: "converge", run_id: runId })` 판정을 따른다. `converge`는 핀이 빠진 단위가 있으면 `verdict: "repair"`와 `missingPins`, 네 번째 호출이면 `stop`, 그 밖에는 `land`를 돌려준다. 다섯 번째 호출은 `ERR_HAM_CONVERGE_BUDGET` 오류를 낸다.

## 멈추는 조건

- 사전 검토에서 `[사전검토 판정: 재설계 권고]`가 나온 경우 사용자 표결 없이 수정하지 않는다.
- `converge`가 `verdict: "stop"` 또는 `ERR_HAM_CONVERGE_BUDGET`을 낸 경우 수리를 멈추고 상태를 보고한다.
- `ERR_HAM_SCOPE_OVERLAP`, `ERR_HAM_PATH_ESCAPE`, `ERR_HAM_DEP_CYCLE` 같은 쿼크 검증 오류가 나면 계획을 고치기 전에 파일을 쓰지 않는다.
