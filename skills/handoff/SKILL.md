---
name: handoff
description: 검증된 사실과 남은 작업을 기계 증거와 결합해 공유 핸드오프 스토어에 저장하고 다른 에이전트, 격리 작업자, 워크트리에서 복원·조회·보존·위임한다.
---

# handoff

의도적인 작업 중단이나 다른 에이전트(Antigravity, Claude Code, 외부 CLI, 격리 작업자)로의 작업 인계 시 검증된 사실과 작업 공간 기계 증거만 압축해 공유 정본(`~/.hstack/handoffs/<workspaceKey>`)에 저장하고 복원한다. 단일 세션 안 문맥 부하 대응은 훅이 `auto-checkpoint.json`으로 자동 처리하고, 이 스킬은 명시적 인계와 워크트리 간 공유에 쓴다. 같은 Git 저장소의 linked worktree는 메인 저장소 기준 `<workspaceKey>`를 공유하며 레거시 호스트 경로와 v1 키 스냅샷도 자동으로 읽기 폴백한다.

## 언제 쓰는가

작업을 의도적으로 중단하고 다음 세션으로 넘길 때, 다른 호스트나 linked worktree에서 작업을 이어받을 때, 격리 작업자에게 검증된 사실과 남은 작업만 넘겨 위임할 때 쓴다.

## 호출법

`/handoff [save|load|list|pin|unpin|list_pinned|clear|delegate]` 또는 Claude Code에서 `/hstack:handoff`로 호출한다. Antigravity는 `mcp_hstack_gate_manage_handoff`와 `invoke_subagent`(`hstack-worker`), Claude Code는 `mcp__plugin_hstack_gate__manage_handoff`와 `Agent`(`hstack-worker`)를 쓴다. 외부 CLI와 격리 작업자는 아래 명령을 직접 실행한다.

```sh
node <plugin>/scripts/mcp/server.mjs --cli handoff <save|load|list|pin|unpin|list_pinned|clear> [--cwd <dir>] [--id <id>] [--objective <text>] [--fact <text>] [--task <text>] [--failed <text>] [--risk <text>] [--pin-owner <owner>] [--data-dir <dir>]
```

## 절차

1. `save`(기본값)는 직접 읽거나 실행해 확인한 사실(`verified_facts`), 실패한 접근(`failed_approaches`), 남은 작업(`remaining_tasks`), 목표(`objective`), 열린 위험(`open_risks`)을 정리해 `manage_handoff`로 저장하고 스냅샷 식별자와 경고를 안내한다.
2. `load [snapshot_id]`는 지정 식별자 또는 최신 스냅샷을 불러온다. `[작업 트리 변동 감지]` 경고가 나오면 변경 파일을 직접 다시 읽은 뒤 작업을 이어간다.
3. `list`는 현재 작업 공간과 레거시 경로의 스냅샷 목록을 조회한다. `pin`과 `unpin`은 `pin_owner`로 보존을 지정하거나 해제하고, `list_pinned`는 보존 지정 스냅샷을 조회하며, `clear`는 보존 지정이 없는 스냅샷만 삭제한다.
4. `delegate`는 최신 스냅샷을 저장하거나 불러온 뒤 격리 작업자(`hstack-worker`)에게 압축된 인수인계서와 작업 범위만 넘기고, 작업이 끝나면 변경 파일과 검증 결과를 직접 확인한다.

## 멈추는 조건

- `load`로 불러온 스냅샷에 `[작업 트리 변동 감지]` 경고가 있는데 현재 변경 파일을 확인하지 못한 경우 구현을 시작하지 않는다.
- 공유 스토어 경로가 심볼릭 링크이거나 손상된 JSON으로 fail-closed 거부된 경우 추측으로 이어가지 않고 오류를 보고한다.
