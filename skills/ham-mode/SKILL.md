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
- 3: 사용자에게 묻지 않고 `hstack-graph`의 v2 쓰기 절차를 따른다. `ham_plan`이 준 `runId`와 `graphSpecPath`로 컴파일한다. 작업자는 엔진이 준 `worktreePath`에서 일한다.
  1. `integrate`가 `idle`이면 `graph status`로 Run 상태를 본다.
  2. Run이 `completed`일 때만 `graph land --allow dirty-nonoverlap`으로 착륙한다. 현재 브랜치가 `main`, `master` 또는 원격 기본 브랜치면 `--mode branch --branch hstack/<runId>`를 붙인다.
  3. `completed`가 아니면 `ham_plan({action:"converge", run_id:runId})`를 부른다. 서버가 Run을 직접 읽으므로 실패 목록은 넘기지 않는다. `converge`는 재계획을 포함해 턴당 4회까지다.
  4. `decision=repair`면 반복 수리 때마다 `graph status`를 다시 읽고, `units=`의 각 논리 ID를 `state.logicalOutputMap[logicalId]`로 현재 물리 노드 ID로 바꿔 `inject-repair`의 `node`에 넘긴다. 수리 작업자를 실행하고 다시 통합한다. `decision=land`면 완료 상태를 확인하고 2번을 따른다.

## 멈추는 조건

- 사전검토가 재설계를 권고했다. 사용자 표결 없이 고치지 않는다.
- `decision=stop`이면 `land`를 부르지 않는다. 실패 단위와 실패 영수증 경로, 보존된 참조 `refs/hstack/runs/<runId>/accepted`를 보고한다.
- 재계획에서 `ERR_HAM_BUDGET`이 나오면 마지막 티어로 진행한다. 수렴 예산이 소진되면 더 수리하지 않는다.
- `ERR_HAM_WRITES_BEFORE_PLAN`은 첫 계획 전에 저장소 파일을 바꿔 계획이 거절됐다는 뜻이다. 그 턴은 기존 원장 대조로 판정한다. 다음부터는 어떤 쓰기보다 먼저 `ham_plan`을 부른다.

최종 응답은 한국어 문장으로 쓴다. 도구 결과의 영수증 줄을 옮겨 적지 않는다.
