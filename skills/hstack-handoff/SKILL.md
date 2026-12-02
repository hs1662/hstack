---
name: hstack-handoff
description: 현재 세션의 검증된 팩트와 남은 작업을 기계 근거와 결합해 공유 핸드오프 스토어(~/.hstack/handoffs)에 저장하거나, 다른 에이전트·격리 작업자·워크트리에서 복원·목록 조회·위임합니다. 사용자가 /hstack-handoff 또는 핸드오프 저장·불러오기·목록·위임을 요청할 때 사용합니다.
---

# 팩트 증류 컨텍스트 핸드오프

컨텍스트가 길어지거나 다른 에이전트(Antigravity, Claude Code, 외부 CLI·격리 작업자)로 작업을 인계할 때, 추측을 배제한 핵심 팩트와 작업 공간의 기계 근거만 압축해 공유 정본(`~/.hstack/handoffs/<workspaceKey>`)에 저장·복원한다.
같은 Git 저장소의 linked worktree(`git worktree add`)는 공통 메인 저장소 기준의 동일한 `<workspaceKey>`를 공유하며, 레거시 호스트 경로와 v1(12자 키) 스냅샷도 자동으로 읽기 폴백한다.

## 호스트·실행 환경별 공통 호출법

- **Antigravity**: MCP 도구 `mcp_hstack_gate_manage_handoff`, 격리 위임 `invoke_subagent`(`TypeName: "hstack-worker"`)
- **Claude Code**: MCP 도구 `mcp__plugin_hstack_gate__manage_handoff`, 격리 위임 `Agent`(`subagent_type: "hstack-worker"`)
- **외부 CLI·격리 작업자**: `node <plugin>/scripts/mcp/server.mjs --cli handoff <save|load|list|pin|unpin|clear> [--cwd <dir>] [--id <id>] [--objective <text>] [--fact <text>] [--task <text>] [--failed <text>] [--risk <text>] [--pin-owner <owner>] [--data-dir <dir>]`

## 지원 하위 모드

1. **`save` (기본값)**:
   - 지금까지 직접 읽거나 실행해 확인한 사실(`verified_facts`), 시도했으나 실패·폐기한 접근(`failed_approaches`), 남은 작업(`remaining_tasks`), 목표(`objective`), 필요 시 열린 위험(`open_risks`)을 정리한다.
   - `manage_handoff`(또는 `--cli handoff save`)를 호출해 작업 공간 공유 스냅샷을 저장한다.
   - 반환된 스냅샷 식별자와 미확인 경고(있을 경우)를 한국어로 간결하게 안내한다.
2. **`load [snapshot_id]`**:
   - `manage_handoff`(또는 `--cli handoff load`)를 호출한다(`snapshot_id` 생략 시 최신 스냅샷 자동 로드).
   - `[작업 트리 변동 감지]` 경고가 포함되면 현재 작업 공간의 변경 파일부터 파일 읽기 도구나 `git status`로 다시 확인한다.
   - 복원된 목표, 실패한 접근, 남은 작업 목록을 기준으로 후속 작업을 이어간다.
3. **`list`**:
   - `manage_handoff`(또는 `--cli handoff list`)를 호출해 현재 작업 공간과 레거시 경로에 저장된 최근 스냅샷 목록을 확인한다.
4. **`delegate`**:
   - 먼저 `manage_handoff`로 최신 스냅샷을 저장하거나 불러와 핵심 팩트와 남은 작업을 확보한다.
   - Antigravity에서는 `invoke_subagent`(`TypeName: "hstack-worker"`, `Role: "팩트 기반 격리 작업자"`), Claude Code에서는 `Agent`(`subagent_type: "hstack-worker"`)로 압축된 인수인계서와 구체적인 작업 범위만 넘긴다.
   - 작업자 완료 후 변경된 파일과 검증 결과를 직접 확인한다.
