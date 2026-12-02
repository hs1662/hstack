# RFC 0003: hstack v1.0 최우선 5대 심층 연구 설계서 (DR-01 ~ DR-05)

> 상태: 역사 기록. 이 문서는 v1 시절 설계 기록이며 현행 v2.0 구현과 다르다. 현행 구성과 계약은 [README.ko.md](../../README.ko.md)를 따른다.

- 상태: 실행 가능한 연구·구현 명세서 (1차 프로토타입 실측 반영)
- 상위 문서: [0002-v1-cybernetic-proof-kernel.ko.md](file:///root/work/hstack/docs/rfc/0002-v1-cybernetic-proof-kernel.ko.md)
- 작성일: 2026-11-30

이 문서는 `hstack` v1.0을 창조하기 위한 최우선 5대 심층 연구 프로그램(DR-01 ~ DR-05)의 수학적 모델, 자료구조, 프로토콜, 호환 폴백 전략, 정량 실험 설계, 그리고 **이 설계가 틀렸을 때 즉시 폐기하기 위한 반증 기준**을 명세한다.

---

## DR-01: 인과적 쓰기-시-복사 커널과 단일 HLC 이벤트 원장 (`L0`)

- **통합 주제**: #13(커널 격리·계보), #14(증분 머클 저장소·무락 WAL), #15(증분 바이트 커서·호스트 능력 협상)
- **현행 코드 한계**: [shell-tree.mjs](file:///root/work/hstack/scripts/governance/shell-tree.mjs#L389-L605)의 4중 시계 사후 귀속 추론, [receipt.mjs](file:///root/work/hstack/scripts/ham/receipt.mjs#L61-L87)의 빈 인덱스 `git add -A`와 서브모듈 거부, [decide-post.mjs](file:///root/work/hstack/scripts/transcript/decide-post.mjs#L74-L151)의 제곱 시간 리플레이, [wal-store.mjs](file:///root/work/hstack/scripts/graph/wal-store.mjs#L211-L279)의 전역 단일 락 + 전체 상태 직렬화.

### 1. 수학 모델과 자료구조
1. **하이브리드 논리 시계(HLC)** — 구현: [hlc-ledger.mjs](file:///root/work/hstack/scripts/v1/hlc-ledger.mjs#L20-L80)
   - 타임스탬프는 3-튜플 `(pt, lc, node)`이며, 송신(로컬 사건)과 수신(원격 사건 `m`)의 전이식은 다음과 같다.
     ```text
     pt' = max(pt, wall),         lc' = (pt' == pt) ? lc + 1 : 0
     pt' = max(pt, m.pt, wall),   lc' = 동률 시 max(lc, m.lc) + 1 (단독 최대 시 해당 lc + 1, wall 최대 시 0)
     ```
   - 직렬화 포맷은 12자리 고정폭 16진수 물리시각 + 6자리 16진수 논리카운터 + 노드 식별자(`<ptHex>-<lcHex>-<node>`)로, **문자열 사전순 정렬이 곧 엄격한 인과 전순서**를 보장한다.
2. **증분 바이트 커서 $O(\Delta)$ 이벤트 원장** — 구현: [hlc-ledger.mjs](file:///root/work/hstack/scripts/v1/hlc-ledger.mjs#L83-L162)
   - 커서 상태 `{ offset, inode, lineCount }`를 세션 체크포인트에 유지하고, `stat.ino` 불일치 또는 `stat.size < offset`일 때만 0으로 리셋한다.
   - 매 훅 호출은 `offset`부터 파일 끝까지의 차분 바이트만 읽고, 마지막 개행(`0x0a`) 이전 완성 줄만 파싱해 미완성 꼬리 바이트를 다음 호출로 안전하게 이월한다.
3. **커널 네이티브 OverlayFS `upperdir` 직접 차분 → 증분 머클 트리** — 구현: [hlc-ledger.mjs](file:///root/work/hstack/scripts/v1/hlc-ledger.mjs#L165-L299)
   - `unshare -rm` 내에서 `mount -t overlay -o lowerdir=<repo>,upperdir=<upper>,workdir=<work> <mnt>`를 기동하고, 종료 후 `<repo>` 전체가 아닌 `<upper>`만 재귀 순회한다.
   - OverlayFS 화이트아웃 변환 규칙:
     - `lstat.isCharacterDevice() && lstat.rdev === 0` → `deleted` 목록 및 머클 항목 `D\0<relPath>` (Git 인덱스 `--remove` 직결).
     - 일반 파일 → SHA-256 내용 해시 및 머클 항목 `F\0<relPath>\0<mode>\0<sha256>`.
     - 심볼릭 링크 → 타깃 검증 후 `L\0<relPath>\0<digest>`.
   - 전체 저장소 크기 $N$과 무관하게 **실제 변경 파일 수 $O(\Delta_{\text{changed}})$**만으로 변경 집합과 머클 다이제스트를 확정하며, 원본 저장소 `lowerdir`은 커널 경계에 의해 단 1바이트도 수정되지 않는다.

### 2. 비-Linux 및 호스트 능력 협상 폴백 매트릭스

| 환경 | 격리 엔진 | 차분 측정 방식 | 보장 수준 |
| :--- | :--- | :--- | :--- |
| Linux 5.11+ (`unshare` + `overlay` + `landlock`) | 커널 OverlayFS + Landlock 자체 제한 | `upperdir` 직접 스캔 `O(변경파일수)` | 커널 강제 원본 무오염 + 0% 귀속 오탐 |
| Linux (`unshare` 차단 컨테이너) | 분리 `git worktree` + `bwrap` 읽기전용 바인드 | 워크트리 전용 `git status` + 증분 인덱스 | 워크트리 단위 완전 격리 |
| macOS (APFS) | `cp -cR` (APFS 클론 `reflink`) 또는 분리 `git worktree` | APFS 복제본 차분 / 워크트리 인덱스 | 쓰기-시-복사 즉시 격리 |
| 기타/제한 환경 | 기존 `hstack:graph` 분리 워크트리 | HLC 이벤트 로그 + 워크트리 봉인기 | 안전 폴백 |

### 3. 실험 프로토콜 및 1차 실측 결과
- **Bench 1 (200턴·2,000줄 JSONL 누적 스캔)**: 현행 전수 재파싱 `541.75 ms` (201,000줄 파싱) 대 v1.0 증분 커서 **`29.09 ms`** (2,000줄, 턴당 `0.145 ms`) → **18.6배 고속화, 파싱량 100.5배 절감**.
- **Bench 2 (2,000파일 Git 저장소 3파일 수정)**: 현행 `treeOid` 중앙값 `121.88 ms` 대 v1.0 `upperdir` 스캔 **`7.39 ms`** → **16.5배 고속화** (실제 생성·수정·삭제 화이트아웃 3건 100% 정확 감지 및 원본 무오염 검증 완료).
- **추가 확장 실험 (Phase 3)**: 10,000~100,000파일 합성 모노레포 및 서브모듈 포함 저장소에서 `upperdir` 스캔이 15ms 이하 상수 시간을 유지하고, `landlock` 적용 시 절대경로 원본 침해 시도가 `EACCES`로 차단됨을 검증한다.

### 4. 반증 및 폐기 기준
- Linux 표준 배포판의 비특권 환경에서 OverlayFS 화이트아웃 생성이나 `worktree` 내 빌드 도구(`node_modules` 하드링크/소켓 등)가 5% 이상 호환 오류를 일으키면, OverlayFS 기본 활성화를 철회하고 APFS/btrfs `reflink` + 분리 워크트리 조합을 주 경로로 승격한다.
- 1,000턴 트랜스크립트에서 증분 커서 P99 지연이 `5 ms`를 넘으면 체크포인트 직렬화 포맷을 이진 프레임으로 교체한다.

---

## DR-02: 의미론적 스코프 대수와 불변식 보존 제어흐름 게이트 (`L2-A`)

- **통합 주제**: #8(의미론적 스코프 대수), #10(지배자 서킷브레이커), #11(오라클-매개 증분 동치류 캐시)
- **현행 코드 한계**: [admission.mjs](file:///root/work/hstack/scripts/graph/admission.mjs#L161-L178)의 리터럴 경로 접두사(`covers`), [destructive-edit.mjs](file:///root/work/hstack/scripts/governance/destructive-edit.mjs#L261-L294)의 토큰 `>0 → 0` 정규식, [pre-tool-gate.mjs](file:///root/work/hstack/scripts/pre-tool-gate.mjs#L380-L413)의 1회 차단 후 자동 통과 취약점, [incremental.mjs](file:///root/work/hstack/scripts/graph/incremental.mjs#L98)의 v2 쓰기 증분 재사용 전면 중단.

### 1. 대수적 격자 모델과 인과 원뿔
각 작업 단위 `u`의 의미론적 스코프 `S(u)`를 네 성분의 곱격자(Product Lattice)로 정의한다.
```text
S(u) = (P_u, Sigma_pub(u), C_u, E_u)
```
- `P_u`: 쓰기 파일 경로 집합.
- `Sigma_pub(u)`: 해당 파일이 내보내는 공개 심볼·함수 시그니처·타입·상수 인터페이스 집합.
- `C_u`: 역방향 임포트·호출 그래프에서 `Sigma_pub(u)`에 도달 가능한 **영향 원뿔(Light Cone)** 경로 집합.
- `E_u`: `{fs, net, env, schema, lock, auth}` 부분집합으로 표현하는 부작용 효과 비트마스크.

두 단위 `u`, `v`의 **의미론적 직교성 술어**는 다음과 같다.
```text
u ⊥ v  <=>  (P_u ∩ P_v = ∅)
         ∧  (Sigma_pub(u) ∩ Imports(v) = ∅)
         ∧  (Sigma_pub(v) ∩ Imports(u) = ∅)
         ∧  (E_u ∩ E_v ∩ {schema, lock} = ∅)
```
- $P_u \cap P_v = \varnothing$라도 $u$가 수정하는 공개 심볼을 $v$가 참조하면 $u \not\perp v$로 판정하고, 컴파일 시점에 **인터페이스 계약 장벽 노드**를 자동 삽입하거나 직렬화해 통합 시점의 의미론적 충돌을 선제 봉쇄한다.

### 2. 2단계 무의존 구문 분석 전략 및 지배자 서킷브레이커
1. **외부 의존성 0 준수 하이브리드 추출기 (`scripts/v1/semantic-scope.mjs` — Phase 2 구현 예정)**:
   - 1계층(기본 내장): Node.js ESM/JS/TS용 경량 렉서·재귀하강 구문 분석기로 `import`/`export`, 함수 선언, 분기 조건(`if`/`try`/`catch`/`throw`/`return`)을 외부 패키지 없이 1ms 내에 추출.
   - 2계층(선택 플러그인): 타 언어(Python/Go/Rust) 저장소에서는 로컬 설치된 `tree-sitter` 또는 언어별 표준 파서(`python3 -c 'import ast'`)를 어댑터로 호출.
2. **제어흐름 지배자(Dominator) 기반 불변식 서킷브레이커**:
   - 보안 핵심 함수(인증·만료·`timingSafeEqual`·파일 락)의 진입점에서 민감 싱크(응답 반환·파일 쓰기·상태 커밋)로 가는 모든 제어흐름 경로를 지배(dominate)하는 가드 노드를 식별한다.
   - 다음 세 가지 의미적 무력화를 모두 차단한다: (a) 가드 제거, (b) 항진 조건 단락(`if (true || verify())`), (c) 여러 턴에 걸친 분할 삭제(누적 diff 기반 검사).
   - **상태적 해제 토큰**: 현행 1회 차단 후 자동 해제([pre-tool-gate.mjs](file:///root/work/hstack/scripts/pre-tool-gate.mjs#L380-L413))를 폐기하고, 오직 `hstack-challenger` 또는 사용자 표결이 **특정 `diffDigest`에 대해 서명한 해제 영수증**을 제시할 때만 동일 변경을 허용한다.
3. **오라클-매개 증분 동치류 캐시**:
   - 상위 쓰기 노드가 재실행되더라도 공개 시그니처 해시 `abiDigest(Sigma_pub)`와 해당 단위의 통과 오라클 결과가 불변이면, 하위 노드의 `upstream` 오염을 소거해 불필요한 연쇄 재실행을 생략한다.

### 3. 실험 프로토콜 (Phase 2 검증 대상)
- `hstack` 저장소의 최근 100개 실제 커밋 쌍을 재생해, 현행 `covers` 경로 겹침 모델 대 의미론적 스코프 대수의 **실제 의미 충돌 예측 정밀도·재현율**을 측정한다.
- 20종 우회 편집(조건 단락, 헬퍼 추출 리팩터링 정상 사례, 20줄×2회 분할 삭제, 주석 위장)에 대해 현행 `destructive-edit.mjs` 대 지배자 서킷브레이커의 **오탐률과 미탐률**을 대조한다.

### 4. 반증 및 폐기 기준
- 경량 구문 추출기가 실제 저장소에서 정상 리팩터링(헬퍼 함수 분리)에 대해 오탐률 5% 이상을 내거나 파일당 분석 지연이 10ms를 넘으면, 지배자 분석 대상을 민감 경로(`TIER_1`)와 `export` 경계로 한정해 정밀도를 재조정한다.

---

## DR-03: 베이지안 잡음 군집검사 통합기와 벡터 리아푸노프 수렴 제어기 (`L3`)

- **통합 주제**: #2(벡터 리아푸노프 수렴기), #4(잡음 허용 군집검사), #5(투기적 부분순서 통합), #12(종료성 보장 합병 재작성)
- **현행 코드 한계**: [bisect.mjs](file:///root/work/hstack/scripts/graph/bisect.mjs#L20-L65)의 단조성 가정(`non-monotone` 즉시 포기)과 소배치($B_{\max} \le 4$), [integrator.mjs](file:///root/work/hstack/scripts/graph/integrator.mjs#L33-L47)의 단일 체인·동일 게이트 강제, [converge.mjs](file:///root/work/hstack/scripts/ham/converge.mjs#L15-L25)의 스칼라 감소 강제와 핑퐁 수리.

### 1. 비대칭 잡음 채널 베이지안 군집검사 — 구현: [bayesian-integrator.mjs](file:///root/work/hstack/scripts/v1/bayesian-integrator.mjs#L1-L189)
- 후보 크기 `n`에 대한 가설 공간은 `{정상(clean), 단일결함(s:i), 쌍별상호작용(p:i,j), 다중결함(multi)}` 네 부류로 구성한다.
- 비대칭 잡음 채널 파라미터: 정상 집합의 오실패율 `alpha = P(red | clean)`, 결함 집합의 오통과율 `beta = P(green | buggy)` (`beta << alpha`).
- 부분집합 `S`의 관측 결과 `y ∈ {red, green}`에 대한 베이즈 사후 갱신:
  ```text
  P(H | S, y) ∝ P(H) * L(y | H, S)
  L(red | H, S) = (1 - beta) if H breaks S else alpha
  ```
- 다음 프로브 선택은 **기대 정보 이득(EIG)** 최대화:
  ```text
  S* = argmax_S [ H(P) - P(red|S)*H(P_red,S) - P(green|S)*H(P_green,S) ]
  ```
- 핵심 돌파구: $R \subseteq G$ 같은 비단조 관측이 발생해도 즉시 포기하지 않고 우도 갱신으로 순수 플레이키(`clean_flake`)와 진짜 쌍별 상호작용(`interaction`)을 분리한다.

### 2. 사전식 벡터 리아푸노프 제어기와 합병 재작성 — 구현: [bayesian-integrator.mjs](file:///root/work/hstack/scripts/v1/bayesian-integrator.mjs#L191-L286)
- 라운드 `k`의 4차원 벡터 포텐셜:
  ```text
  V(k) = (N_unaccepted(k), N_failing_assertions(k), D_conflict_edges(k), H_error_classes(k))
  ```
- 전이 규칙:
  1. 상호작용 쌍 $(u, v)$가 확정되고 `mergeDepth < maxMergeDepth`이면 개별 수리 대신 **`co_design_merge`**를 반환해 두 노드의 `writeScope`를 단일 공동 조정 노드로 합병한다.
     - **유한 종료성 증명 스케치**: 합병 1회마다 그래프의 활성 논리 노드 수 $|V_{\text{live}}|$가 엄격히 1 이상 감소하고($|V'| \le |V| - 1$), 수리 단계마다 $\mathbf{V}(k) \prec_{\text{lex}} \mathbf{V}(k-1)$이며 각 성분은 자연수 하한 0을 가지므로, 합병과 수리의 어떤 조합도 유한 단계 내에 반드시 종료(`land` 또는 `stop`)한다.
  2. 직전 라운드들과 동일한 위상 지문 `(astDiffDigest, sortedErrorSignatures)`가 재출현하면 **리미트 사이클(`limit_cycle`)**로 즉시 정지해 헛수리를 끊는다.
  3. 노드 수가 `2→2`로 같더라도 실패 어설션 수가 `10→3`으로 줄어 $\mathbf{V}(k) \prec_{\text{lex}} \mathbf{V}(k-1)$이면 실질 진전으로 인정해 수리를 지속한다.

### 3. 실험 프로토콜 및 1차 실측 결과
- **Bench 3 (200회 몬테카를로, $n=8$, $\alpha=0.10$, $\beta=0.005$, 플레이키 25%·단일결함 45%·상호작용 30%)**:
  - 현행 `bisect.mjs`: 정확 귀속 **`55.0%`**, 비단조 포기 **`16.5%`**, 오지목 **`28.5%`**, 평균 게이트 호출 **`7.94회`**.
  - v1.0 베이지안 군집검사: 정확 귀속 **`91.0%`**, 비단조 포기 **`0.0%`**, 오지목 **`9.0%`**, 평균 게이트 호출 **`6.05회`**.
- **Bench 4 (수렴 제어기 4대 시나리오)**: 현행 `converge.mjs` **`25.0%`** 대 v1.0 벡터 리아푸노프 **`100.0%`**.
- **추가 확장 실험 (Phase 3)**: 이종 게이트 노드의 투기적 부분순서 통합 격자 시뮬레이션과 `integrator.mjs` 실전 엔진 결합 시 총 통합 시간 단축 배수 측정.

### 4. 반증 및 폐기 기준
- 실제 테스트 스위트의 플레이키율 $\alpha$가 시간 상관(연속 실패 버스트)을 보여 독립 베르누이 우도 모델의 오지목률이 15%를 넘으면, 마르코프 2상태 잡음 모델(버스트 상태 전이 확률 포함)로 우도 함수를 교체한다.

---

## DR-04: 커버리지·국소 변이 결합 오라클과 증명자-검증자 실행 가능 반례 게임 (`L2-B` & `L4-A`)

- **통합 주제**: #9(증거-결합 실행 증명), #16(유인 양립 메커니즘 디자인), #17(실행 가능 반례 교차 합의)
- **현행 코드 한계**: [receipt.mjs](file:///root/work/hstack/scripts/ham/receipt.mjs#L148-L161)의 `exit 0` 의존과 `oracleScope` 밖 헬퍼 약화 미탐지, [decide-gate.mjs](file:///root/work/hstack/scripts/governance/decide-gate.mjs#L2603-L2660)의 `E7`/`E9`/`E10`/`E11` 자동 완화 탈출구, [cross-audit.mjs](file:///root/work/hstack/scripts/ham/cross-audit.mjs#L106-L123)의 마지막 줄 텍스트 태그 의존과 아첨 편향.

### 1. 무의존 `NODE_V8_COVERAGE` + OverlayFS 국소 변이 탐침 (`scripts/v1/mutation-oracle.mjs` — Phase 2 구현 예정)
1. **수정 라인 커버리지 교집합 증명**:
   - Node.js 18+ 내장 환경 변수 `NODE_V8_COVERAGE=<tmpDir>`로 오라클 실행 시 실제 실행된 바이트 오프셋 범위(`functions[].ranges`)를 수집한다(외부 패키지 0개).
   - `upperdir` 차분에서 추출한 수정 파일의 변경 줄 집합 $\Delta L$과 V8 커버리지 실행 줄 집합 $C_{\text{exec}}$의 교집합 비율 $\rho_{\text{cov}} = |\Delta L \cap C_{\text{exec}}| / |\Delta L|$이 최소 임계치(기본 `0.80`) 미만이면 `UNCOVERED_MODIFICATION`으로 반려한다.
2. **1초 미만 국소 차분 변이 탐침(Local Micro-Mutation Probe)**:
   - 변경된 실행 가능 분기 중 최대 $m = 3$개 핵심 연산자(`=== ↔ !==`, `< ↔ >=`, `&& ↔ ||`, 조기 `return` 반전)를 골라 DR-01의 OverlayFS 일회용 스냅샷에 1개씩 주입하고 해당 단위 오라클을 재실행한다.
   - 변이 사멸률(Mutation Kill Ratio)이 `0`이면 테스트가 수정 코드를 검증하지 못하는 가짜 오라클(`WEAK_ORACLE`)로 판정한다.

### 2. 순차 증명자-검증자 실행 가능 반례 게임 (`scripts/v1/counterexample-audit.mjs` — Phase 2 구현 예정)
- **프레이밍 편향 원천 차단**: 감사관에게 구현 에이전트가 작성한 설명이나 설득 브리프를 전달하지 않고, 엔진이 직접 생성한 순수 `git diff` + 호출 그래프 + 오라클 커버리지 요약만 입력한다.
- **경성 거부권의 실행 증명 요건**:
  - 이종 모델 감사관(검증자)은 OverlayFS 읽기-쓰기 격리 사본 위에서 **실제로 실패하는 최소 재현 테스트 스크립트(Failing Witness)** 또는 **지배자 불변식 위반 트레이스**를 제출하고, 엔진이 이를 직접 실행해 `before(base) === pass && after(patch) === fail`(또는 보안 불변식 위반 `exit !== 0`)을 독립 재현할 때만 경성 거부(`HARD_VETO`)가 발동한다.
  - 단순 의견·스타일 지적은 실행 반례가 없으므로 비차단 권고(`ADVISORY`)로 분리한다.
- **유인 양립적 단조 에스컬레이션**:
  - `E7`/`E11`의 "3회 반려 후 자동 통과" 탈출구를 삭제한다. 반복 실패 시 자율 권한은 단조 축소(직접 수정 → 격리 워커 핸드오프 → 교차 모델 반례 검증 → 최종 인간 명시적 위험 인수 서명)만 가능하므로, 보상 해킹 기대 효용이 정상 준수 효용보다 항상 낮아진다.

### 3. 실험 프로토콜 (Phase 2 검증 대상)
- 20종 적대적 테스트셋(빈 테스트 통과, 무관한 파일 테스트 실행, `oracleScope` 밖 공용 헬퍼 무력화, 조건 단락 백도어, 경계값 오프바이원 버그, 예외 삼키기 등)을 구성해 현행 `receipt.mjs` 대 커버리지·국소 변이 오라클·실행 반례 게임의 **탐지율과 추가 실행 지연**을 측정한다.

### 4. 반증 및 폐기 기준
- 국소 변이 3건 탐침의 중앙값 지연이 `3초`를 초과하거나 등가 변이(equivalent mutant)로 인한 오탐률이 `10%`를 넘으면, 변이 대상을 새로 추가된 조건 분기(`if`/`throw`/경계 비교) 1~2개로 좁히고 `TIER_1`·`Tier 2+` 변경에만 선택 적용한다.

---

## DR-05: 임계 감속 기반 세션 항상성 제어기와 적응 면역 기억 (`L1` & `L4-B`)

- **통합 주제**: #1(임계 감속·변화점 탐지), #3(최소 에너지 컨텍스트 증류), #6(능동 의미 팬인), #7(맥락적 밴딧 라우팅), #18(단일 다국어 분류기)
- **현행 코드 한계**: [prose-rules.mjs](file:///root/work/hstack/scripts/analyzer/prose-rules.mjs#L122)의 비라틴어 0% 탐지·확장라틴어 버그, [language-canary.mjs](file:///root/work/hstack/scripts/governance/language-canary.mjs#L232-L245)와 분석기의 이중 불일치, [thrashing-detector.mjs](file:///root/work/hstack/scripts/governance/thrashing-detector.mjs#L4-L47)의 고정 스칼라 임계치, [audit-report.mjs](file:///root/work/hstack/scripts/audit-report.mjs)의 무학습 일회성 로그.

### 1. 단일 정본 유니코드 스크립트 분류기 — 구현: [homeostasis-guard.mjs](file:///root/work/hstack/scripts/v1/homeostasis-guard.mjs#L1-L135)
- 펜스(닫힘·미닫힘), 인라인 코드, URL, 경로, 식별자, 대문자 약어를 제거한 뒤 ECMAScript 내장 유니코드 스크립트 속성(`\p{Script=Hangul}`, `Latin`, `Han`, `Hiragana`, `Katakana`, `Cyrillic`, `Arabic`)을 단일 패스로 집계한다.
- 비라틴어 문자 체계 이탈(`non_latin_script_drift`), 확장 라틴어 유럽어 문장(`low_hangul_purity`), 한영 혼성 문단 내 삽입 영어 절(`embedded_foreign_clause`)을 하나의 정본 함수로 판정해 `analyzer`와 `language-canary`의 불일치를 영구 제거한다.

### 2. 5차원 연속 상태공간 임계 감속(CSD) + CUSUM 항상성 제어기 — 구현: [homeostasis-guard.mjs](file:///root/work/hstack/scripts/v1/homeostasis-guard.mjs#L137-L244)
- 매 스텝 `t`의 5차원 관측 벡터로부터 가중 건강도 스칼라 `s_t ∈ [0, 1]`을 산출한다:
  ```text
  s_t = 0.28*p_lang + 0.22*(1 - H_err) + 0.20*(1 - c_cycle) + 0.15*(1 - u_ctx) + 0.15*P_prog
  ```
- **단측 CUSUM 누적기**: $g_t = \max(0, g_{t-1} + (\mu_0 - s_t - \delta))$. $g_t \ge \lambda$이면 즉시 팩트 증류 핸드오프(`distill_required`).
- **임계 감속 조기 경보(`early_warning_csd`)**: 최근 윈도우 $W=6$에서 평균 건강도가 하락하면서 동시에 **지연-1 자기상관 $\rho_1 \ge 0.45$** 및 **표본 분산 $\sigma^2 \ge 0.012$**가 상승하면, 완전 붕괴 전에 최소 에너지 선제 컨텍스트 증류를 발동한다.

### 3. 적응 면역 기억 및 맥락적 밴딧 보정 — 구현: [homeostasis-guard.mjs](file:///root/work/hstack/scripts/v1/homeostasis-guard.mjs#L246-L287)
- 과거 결함·서킷브레이커·상호작용 충돌의 `(path, signature)`를 로컬 항원 저장소에 기록하고, 경과 시간 `dt`와 반감기 `T_half`(기본 7일)에 대해 2차 면역 부스트를 계산한다.
  ```text
  boost(t) = sum_e [ w_e * (1 + log2(n_e)) * exp(-ln(2) * dt_e / T_half) ]
  ```
- Phase 4에서는 `audit.jsonl`의 실측 완료 시간·토큰·충돌 결과를 보상으로 삼는 **Thompson Sampling / LinUCB 맥락적 밴딧**을 결합해 미보정 고정 상수(`f >= 0.65`, `15분`, `Bmax`)를 저장소별 특성에 맞게 온라인 자동 보정한다.

### 4. 실험 프로토콜 및 1차 실측 결과
- **Bench 5 (다국어·확장라틴어·기술혼용 20건 적대적 코퍼스)**:
  - 현행 `scripts/analyzer.mjs`: 정밀도 `100%`, 재현율 **`41.7%`**, F1 **`58.8%`** (일본어·중국어·러시아어·아랍어 7건 전량 미탐).
  - v1.0 `classifyLanguageV1`: 정밀도 **`100.0%`**, 재현율 **`100.0%`**, F1 **`100.0%`** (정상 한영 기술 문장 8건 오탐 0건).
- 단위 테스트에서 점진적 열화 궤적의 `early_warning_csd` → `distill_required` 선제 발동 및 항원 2차 면역 증폭·지수 감쇠 정확성 검증 완료.
- **추가 확장 실험 (Phase 4)**: 실제 장문 세션 트랜스크립트 30건 재생 시 현행 고정 임계치 대비 조기 탐지 리드타임(평균 몇 턴 먼저 붕괴를 예측하는지)과 오경보율 측정.

### 5. 반증 및 폐기 기준
- 실제 세션 30건 재생에서 임계 감속 조기 경보의 오경보율(정상 완료 세션에 불필요한 증류 권고)이 `10%`를 넘으면, 지연-1 자기상관 단독 조건을 강화해 연속 2스텝 이상 추세 하락이 동반될 때만 경보를 올리도록 히스테리시스를 추가한다.
- 기술 문서 내 정상 한영 혼용 코퍼스 100건에서 `classifyLanguageV1`의 오탐률이 `2%`를 넘으면, 마크다운 표·키-값 행 구조 필터를 1단계 전처리로 보강한다.
