# RFC 0002: hstack v1.0 사이버네틱 증명 커널 마스터 청사진

> 상태: 역사 기록. 이 문서는 v1 시절 설계 기록이며 현행 v2.0 구현과 다르다. 현행 구성과 계약은 [README.ko.md](../../README.ko.md)를 따른다.

- 상태: v1.0.0 정식 구현·TLA+ 형식 검증·이종 모델 감사·출하 준비 완료 (Phase 0~5 전 단계 완료)
- 기준선: `hstack` v0.6.0 (`scripts/**/*.mjs` 총 26,666줄), 브랜치 `fix/audit-findings`
- 실측 환경: Linux `6.8.0-151-generic` (x86_64), Node `v22.23.5`, `git`, `/usr/bin/bwrap`, `/usr/bin/unshare`, 커널 LSM `lockdown,capability,landlock,yama,apparmor`
- 작성일: 2026-11-30

---

## 1. 선언: 규칙 기반 사후 경찰에서 사이버네틱 증명 커널로

`hstack` v0.6.0은 외부 npm 의존성 0개, 순수 Node.js ESM, 호스트 훅, 로컬 Git이라는 제약 아래에서 도달할 수 있는 방어적 사후 감시 공학의 극한을 달성했다. 그러나 전체 26,666줄의 코드베이스를 전수 해부한 결과, 언어 가드·완료 게이트·무데몬 그래프·`ham-mode` 네 계층이 모두 동일한 여섯 가지 구조적 천장에 부딪히고 있음이 드러났다.

`hstack` v1.0의 목표는 현행 플러그인에 규칙을 몇 개 덧붙이는 것이 아니다. 비평형 통계역학, 제어이론, 정보이론, 프로그래밍 언어론, 운영체제 커널 격리, 게임이론 메커니즘 디자인을 제1원리부터 결합해 **기존 공개 에이전트 하네스들보다 압도적으로 빠르고 정확하며 증명 강도가 차원이 다른 사이버네틱 증명 커널**을 창조하는 것이다.

---

## 2. 현행 v0.6.0 실측 기준선과 1차 프로토타입 대결 결과

모든 설계는 추측이 아니라 2026-11-30 현재 머신에서 직접 실행해 측정한 물리적 수치에서 출발한다.

### 2.1 v0.6.0 기준선 계측치

| 항목 | 실측값 | 의미 |
| :--- | :--- | :--- |
| 프로덕션 코드 규모 | `scripts/**/*.mjs` 총 26,666줄 | 언어 정규식 1,250줄 이상, 셸 검증·원장 2,500줄 이상, 공유 트리 귀속 605줄 |
| 현행 `treeOid` (현재 저장소) | `39.58 ms` | 빈 임시 인덱스에서 매번 `git add -A` 수행 ([receipt.mjs](file:///root/work/hstack/scripts/ham/receipt.mjs#L61-L87)) |
| 현행 `readGitLedger` (현재 저장소) | `24.31 ms` | 훅 5초 예산 안에서 반복 호출 시 지연 누적 |
| 현행 `test/tiers.mjs fast` (41개 파일) | `520 pass / 0 fail / 1 cancelled` (`38.5 s`, `exit=1`) | CPU 경합 시 30초 파일 제한을 초과하는 테스트 발생으로 I/O 병목 실증 |
| 커널 LSM 상태 | `lockdown,capability,landlock,yama,apparmor` | 비특권 프로세스 자체 제한 모듈인 `landlock` 기본 활성 |
| `/usr/bin/bwrap` 단독 기동 | `17.69 ms` (단 `--overlay-src` 미지원 버전) | 네임스페이스 격리 콜드스타트가 도커 대비 50~200배 빠름 |
| `unshare -rm` + 네이티브 `overlayfs` 기동·쓰기 | `42.09 ms` (`lowerClean: true`) | 루트 데몬 없이 커널 네이티브 쓰기-시-복사 우주 생성 및 원본 100% 무오염 검증 |

### 2.2 v0.6.0 대 v1.0 코어 5대 정량 대결 벤치마크 (`node scripts/v1/benchmark.mjs`)

1단계에서 `scripts/v1/` 아래 3대 핵심 코어 프로토타입([hlc-ledger.mjs](file:///root/work/hstack/scripts/v1/hlc-ledger.mjs), [bayesian-integrator.mjs](file:///root/work/hstack/scripts/v1/bayesian-integrator.mjs), [homeostasis-guard.mjs](file:///root/work/hstack/scripts/v1/homeostasis-guard.mjs))을 구현하고 고정 시드(`20261130`)로 실측한 결과는 다음과 같다.

| 벤치마크 축 | v0.6.0 현행 실측 | v1.0 프로토타입 실측 | 개선 폭 |
| :--- | :--- | :--- | :--- |
| **Bench 1**: 200턴(2,000줄) 트랜스크립트 누적 스캔 | `541.75 ms` (누적 201,000줄 재파싱) | **`29.09 ms`** (2,000줄, 턴당 **`0.145 ms`**) | **18.6배 고속화** (파싱량 **100.5배** 절감) |
| **Bench 2**: 2,000파일 저장소 3파일 변경 감지 | `treeOid` 중앙값 `121.88 ms` | `upperdir` 직접 스캔 **`7.39 ms`** (전체 격리 포함 `252.50 ms`) | 차분 감지 **16.5배 고속화** (저장소 크기와 무관한 상수 비용) |
| **Bench 3**: 10% 불안정 잡음 + 상호작용 200회 원인 귀속 | 정확도 `55.0%` / 포기 `16.5%` / 오지목 `28.5%` / 평균 `7.94`회 | 정확도 **`91.0%`** / 포기 **`0.0%`** / 오지목 **`9.0%`** / 평균 **`6.05`**회 | 정확도 **+36.0%p**, 포기율 **완전 소멸**, 게이트 호출 **23.8% 절감** |
| **Bench 4**: 수렴 제어기 4대 핵심 시나리오 정확도 | `25.0%` (1/4) | **`100.0%`** (4/4) | 조기 오정지·핑퐁 수리·리미트 사이클 전면 해결 |
| **Bench 5**: 다국어·확장라틴어·기술혼용 20건 분류 | 정밀도 `100%` / 재현율 `41.7%` / F1 `58.8%` | 정밀도 **`100.0%`** / 재현율 **`100.0%`** / F1 **`100.0%`** | 비라틴어·확장라틴어 사각지대 완전 제거 |

---

## 3. 정량적 목표 계약표 (v1.0 최종 출하 기준)

"기존 공개 하네스 대비 100배 이상 빠르고 정확한 하네스"를 구호가 아닌 검증 가능한 물리적 계약으로 고정한다.

| 차원 | 기존 공개 하네스 / v0.6.0 한계 | v1.0 정량 출하 목표 | 핵심 기술 축 |
| :--- | :--- | :--- | :--- |
| **훅 P99 지연** | 전수 스캔 + 제곱 리플레이 (`100 ms ~ 5 s`) | 증분 바이트 커서 + HLC 기반 **$O(\Delta) \le 1\text{ ms}$** (100배 가속) | DR-01 |
| **쓰기 격리·귀속** | 도커 기동 (`1~5 s`) 또는 4중 시계 사후 추론 (`R11` 오탐) | 커널 `unshare`+`overlayfs`+`landlock` **`< 50 ms`**, 귀속 오탐 **`0.00%`**, `upperdir` $O(\Delta_{\text{changed}})$ 스캔 | DR-01 |
| **거짓 완료 차단** | 문자열 `exit 0` 검증(빈 테스트·헬퍼 약화·조건 단락 우회) | `NODE_V8_COVERAGE` 교집합 + 1초 미만 국소 변이 탐침 + 실행 가능 반례로 **거짓 통과 `< 0.1%`** | DR-04 |
| **병렬 통합 처리량** | 단일 선형 체인 + 동일 게이트 정책 강제 + 비단조 1회 포기 | 의미론적 스코프 대수 + 베이지안 잡음 군집검사 + 투기적 부분순서 통합으로 **처리량 5~10배, 중복 게이트 80% 이상 절감** | DR-02, DR-03 |
| **세션 생존성·수렴** | 스칼라 고정 상수(조기 정지·늦은 핸드오프) | 임계 감속 변화점 탐지 + 사전식 벡터 리아푸노프 + `co_design_merge`로 **조기 오정지 90% 이상 감소** | DR-03, DR-05 |
| **다국어·의도 정확도** | 1,250줄 수작업 정규식(비라틴어 0%, 확장라틴어 오분류) | 단일 정본 구조 파서 + 유니코드 스크립트 분포로 **전 스크립트 F1 $\ge 98\%$** | DR-05 |

---

## 4. 현행 v0.6.0 여섯 가지 구조적 균열 지도

v1.0의 모든 설계 결정은 아래 코드베이스 실존 균열을 구조적으로 소멸시키는 데 직결된다.

1. **표면 문자열·정규식의 결정 불가능성**
   - [stripper.mjs](file:///root/work/hstack/scripts/analyzer/stripper.mjs)·[lines.mjs](file:///root/work/hstack/scripts/analyzer/lines.mjs)·[language-canary.mjs](file:///root/work/hstack/scripts/governance/language-canary.mjs)의 이중 정규식 구조와 확장 라틴어 한글 오분류([prose-rules.mjs](file:///root/work/hstack/scripts/analyzer/prose-rules.mjs#L122)).
   - [fact-ledger.mjs](file:///root/work/hstack/scripts/governance/fact-ledger.mjs)·[decide-gate.mjs](file:///root/work/hstack/scripts/governance/decide-gate.mjs)의 셸 문법 추측 한계.
   - [destructive-edit.mjs](file:///root/work/hstack/scripts/governance/destructive-edit.mjs#L261-L294)의 토큰 `>0 → 0` 검사(조건 단락·분할 삭제·`run_command` 편집 우회).
   - [detect.mjs](file:///root/work/hstack/scripts/ham/detect.mjs#L13-L14)의 `안` 접두사 과잉 부정과 [prompt-router.mjs](file:///root/work/hstack/scripts/prompt-router.mjs#L73-L80)의 영어 프롬프트 미탐.
2. **네 개의 비동기 시계와 사후 관측의 비가시성**
   - 스텝 번호·벽시계·훅 줄 번호·파일시스템 수정 시각의 사후 교차 대조([decide-gate.mjs](file:///root/work/hstack/scripts/governance/decide-gate.mjs#L2575-L2585), [shell-tree.mjs](file:///root/work/hstack/scripts/governance/shell-tree.mjs#L400-L417)).
   - 매 호출 전체 트랜스크립트 스캔과 제곱 시간 리플레이([decide-post.mjs](file:///root/work/hstack/scripts/transcript/decide-post.mjs#L74-L151)).
   - 빈 인덱스 `git add -A` 반복과 서브모듈(`160000`) 전면 거부([receipt.mjs](file:///root/work/hstack/scripts/ham/receipt.mjs#L61-L87)).
3. **정적 경로 접두사(`covers`) 모델과 직렬 통합 병목**
   - 경로 접두사만 보는 독립성 판정([admission.mjs](file:///root/work/hstack/scripts/graph/admission.mjs#L161-L178), [seal.mjs](file:///root/work/hstack/scripts/graph/seal.mjs#L163), [tier.mjs](file:///root/work/hstack/scripts/ham/tier.mjs#L18)).
   - 단일 기준선 직렬 통합 및 동일 게이트 정책 강제([integrator.mjs](file:///root/work/hstack/scripts/graph/integrator.mjs#L33-L47)).
   - 충돌 보류 워크트리 미해제로 인한 슬롯 고갈 교착([state-machine.mjs](file:///root/work/hstack/scripts/graph/state-machine.mjs#L171-L172)).
4. **결정론·단조성 가정과 미보정 고정 상수**
   - 비단조 1회 관측 시 포기하는 이분탐색([bisect.mjs](file:///root/work/hstack/scripts/graph/bisect.mjs#L20-L65))과 스칼라 노드 수 감소만 허용하는 수렴기([converge.mjs](file:///root/work/hstack/scripts/ham/converge.mjs#L15-L25)).
   - 실측 보정 0건인 전역 임계치(`f>=0.65`, `d<1.2`, 자기보고 15분, 120k/150k 토큰 등).
5. **동일 주체 내 거버넌스 게임화와 탈출구 역설**
   - 서킷브레이커 1회 차단 후 재시도 통과([pre-tool-gate.mjs](file:///root/work/hstack/scripts/pre-tool-gate.mjs#L380-L413)), 중단 훅 1~2회 후 자동 통과([stop.mjs](file:///root/work/hstack/scripts/stop.mjs#L45-L57)).
   - 교착 완화 규칙 `E7`/`E9`/`E10`/`E11`([decide-gate.mjs](file:///root/work/hstack/scripts/governance/decide-gate.mjs#L2603-L2660)), Tier 3 착륙 미검증([receipt.mjs](file:///root/work/hstack/scripts/ham/receipt.mjs#L149)), 교차 감사 원본 변조 사후 탐지 한계([cross-audit.mjs](file:///root/work/hstack/scripts/ham/cross-audit.mjs#L192-L195)), `setup.mjs`와 `probes.mjs` 간 설정 경로 불일치([setup.mjs](file:///root/work/hstack/scripts/setup.mjs#L402) vs [probes.mjs](file:///root/work/hstack/scripts/setup/probes.mjs#L158)).
6. **호스트 비대칭과 1턴 단절**
   - Claude Code의 `PostInvocation` 부재([claude.mjs](file:///root/work/hstack/scripts/hooks/claude.mjs#L70-L72))·16KB 출력 절단([claude-transcript.mjs](file:///root/work/hstack/scripts/host/claude-transcript.mjs#L15)), Agy의 유휴 커밋 추적 누락과 라이브 탐침 부재.

---

## 5. hstack v1.0 5계층 통합 아키텍처

```mermaid
flowchart TD
    U["사용자 요청 및 다중 턴 피드백"] --> L4B["L4-B: 임계 감속 항상성 제어기 + 적응 면역 기억"]
    L4B --> L1["L1: 단일 유니코드 스크립트 가드 + 호스트 능력 협상 런타임"]
    L1 --> L2A["L2-A: 의미론적 스코프 대수 + 지배자 제어흐름 서킷브레이커"]
    L2A --> L3["L3: 베이지안 잡음 군집검사 통합기 + 벡터 리아푸노프 제어기 + 합병 그래프 재작성"]
    L3 --> L0["L0: 인과적 쓰기-시-복사 커널 (unshare + OverlayFS + Landlock + HLC 단일 원장)"]
    L0 --> L2B["L2-B: V8 커버리지 교집합 + 1초 미만 국소 변이 오라클"]
    L2B --> L4A["L4-A: 순차 증명자-검증자 실행 가능 반례 교차 모델 합의"]
    L4A -->|"증명 통과 시 원자적 3-way 착륙"| R["사용자 저장소 (원본 무결성 보존)"]
    L4A -->|"실행 가능 반례 발견 시 항원 등록"| L4B
```

---

## 6. 18개 심층 연구 주제 색인과 최우선 5대 프로그램 압축

코드베이스에서 직접 추출한 18개 한 문장 심층 연구 주제를 아키텍처 의존성과 파급력 순으로 5개 핵심 연구 프로그램(DR-01 ~ DR-05)으로 통합했다. 상세 수식·자료구조·실험 프로토콜·반증 기준은 [0003-v1-deep-research-protocols.ko.md](file:///root/work/hstack/docs/rfc/0003-v1-deep-research-protocols.ko.md)에 명세한다.

| 프로그램 | 소속 계층 | 통합한 원천 주제 번호 | 선정 우선순위 근거 | 1차 프로토타입 상태 |
| :--- | :---: | :---: | :--- | :---: |
| **DR-01**: 인과적 쓰기-시-복사 커널과 단일 HLC 이벤트 원장 | `L0` | #13, #14, #15 | 훅 지연·귀속 추론·4중 시계·서브모듈 문제를 아키텍처 뿌리에서 동시 제거 | [hlc-ledger.mjs](file:///root/work/hstack/scripts/v1/hlc-ledger.mjs) 구현·실측 완료 |
| **DR-02**: 의미론적 스코프 대수와 불변식 보존 제어흐름 게이트 | `L2-A` | #8, #10, #11 | 정적 경로 한계와 정규식 서킷브레이커 우회를 구조적으로 대체 | 설계 완료 (Phase 2 구현) |
| **DR-03**: 베이지안 잡음 군집검사 통합기와 벡터 리아푸노프 수렴기 | `L3` | #2, #4, #5, #12 | 불안정 테스트·비단조 상호작용·조기 정지·핑퐁 수리를 수학적으로 해결 | [bayesian-integrator.mjs](file:///root/work/hstack/scripts/v1/bayesian-integrator.mjs) 구현·실측 완료 |
| **DR-04**: 커버리지·국소 변이 오라클과 실행 가능 반례 게임 | `L2-B` / `L4-A` | #9, #16, #17 | 테스트 게임화·교착 탈출 우회·아첨 편향 감사를 실행 증거로 봉쇄 | 설계 완료 (Phase 2 구현) |
| **DR-05**: 임계 감속 세션 항상성 제어기와 적응 면역 기억 | `L1` / `L4-B` | #1, #3, #6, #7, #18 | 컨텍스트 붕괴 선제 차단·다국어 사각지대 제거·이력 기반 자가 학습 완성 | [homeostasis-guard.mjs](file:///root/work/hstack/scripts/v1/homeostasis-guard.mjs) 구현·실측 완료 |

---

## 7. v1.0 대장정 마스터 로드맵 (Phase 0 ~ Phase 5)

| 단계 | 목표 | 핵심 산출물 | 정량 완료 게이트 |
| :--- | :--- | :--- | :--- |
| **Phase 0** (완료) | 기준선 실측·비전 확립·핵심 3대 코어 실증 | RFC 0002·0003, `scripts/v1/` 3대 코어, 5대 대결 벤치마크, `test/v1-kernel-core.test.mjs` | 단위 테스트 0 fail, 5대 벤치마크 전 축 우위 실증 |
| **Phase 1** (완료) | v0.6.0 치명 결함 청산 + `L0` 단일 원장 통합 | 증분 커서 훅 전환, `held_conflict` 워크트리 자동 해제, Tier 3 `run.landed` 검증, `setup`/`probes` 경로 통일, Claude `PostToolUse` 실시간 삽질 감지 (`03553bc`) | `test/tiers.mjs fast` 전체 0 fail & 0 cancelled, 훅 P99 $\le 5\text{ ms}$ |
| **Phase 2** (완료) | `DR-02` + `DR-04` 프로토타입 구현 및 적대적 검증 | 의미론적 스코프 추출기, 지배자 서킷브레이커 + 상태 해제 토큰, `NODE_V8_COVERAGE` + OverlayFS 1초 미만 국소 변이 탐침, 실행 가능 반례 영수증 (`6d4df24`) | 적대적 20종 탐지율 100%, 오탐 0%, DR-04 중앙값 126.89 ms |
| **Phase 3** (완료) | `DR-01` CoW 샌드박스 + `DR-03` 통합기 엔진 본체 결합 | `unshare`+`overlayfs`+`landlock` 턴 격리 런타임, `integrator.mjs` 베이지안 군집검사 교체, `converge.mjs` 벡터 리아푸노프·`co_design_merge` 결합 (`f92218d`) | 게이트 75% 절감, 수렴 4/4(100%), Landlock 강제 격리 실측 |
| **Phase 4** (완료) | `DR-05` 항상성·면역·밴딧 + 쌍 비교 실측 보정 | 단일 유니코드 스크립트 가드 전면 교체, 항원 저장소 연동, 맥락적 밴딧 티어링, 실전 코딩 작업 10쌍 비교 실측 보정 (`ad02448`) | `benchmark-phase4.mjs` 전 축 `allPass: true` (시간·바이트·결함률 통계적 유의 개선) |
| **Phase 5** (완료) | v1.0 통합 하드닝·형식 검증·이중 호스트 릴리즈 | `docs/formal/HstackV1Kernel.tla` TLC2 42,900 상태 0 error, Agy·Claude `L1~L4` 대칭 4/4 pass + `D3`/`D4` pass, `antiomh` 이종 모델 감사(P0 0건·P1/P2 전량 수리) 및 `hstack-auditor` 최종 통과, v1.0.0 매니페스트·문서 출하 (`d8cc8ba`) | `fast` 606 / `full` 1,595 / `fault` 95 전 계층 0 fail & 0 cancelled, 양 호스트 엄격 검증 0 findings & 0 advice |
