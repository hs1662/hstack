// 계층 4 Graph: 호스트 브리지 (언어 카나리아 suspect 재검증 — P2-11 "새 세션" 전가 문구 완전 제거)
import { defaultDataDir } from "../core/io.mjs";
import { readSessionState, saveHandoffSnapshot, updateSessionState } from "../governance/handoff-store.mjs";
export function recheckSuspect({ cwd = process.cwd(), sessionId = "", probe = {}, dataDir = defaultDataDir() } = {}) {
  if (!sessionId) return { ok: false, action: "none", error: "sessionId 필요" };
  const state = readSessionState(sessionId, dataDir);
  const status = state?.languageCanary?.status ?? "healthy";
  if (status === "healthy") return { ok: true, action: "keep", status };
  const passed = Boolean(probe?.probePassed) && !Boolean(probe?.schemaError);
  if (passed) {
    updateSessionState(sessionId, (prev) => {
      if (prev.languageCanary) {
        prev.languageCanary.status = "healthy";
        prev.languageCanary.consecutiveDrifts = 0;
      }
      return prev;
    }, dataDir);
    return { ok: true, action: "recovered", status: "healthy" };
  }
  // P2-11: 에스컬레이션 스냅샷은 격리 작업자(hstack-worker) 위임용으로 작성하며 "새 세션" 전가 문구를 절대 쓰지 않는다.
  const saved = saveHandoffSnapshot({
    cwd, dataDir, sessionState: state,
    objective: "언어 이탈 재검증 실패에 따른 격리 작업자(hstack-worker) 인수인계",
    verifiedFacts: ["한국어 카나리아 재검증 프로브가 실패해 현재 작업 트리 증거를 보존했습니다."],
    remainingTasks: ["현재 작업 목표와 미검증 항목을 격리 작업자(hstack-worker)에게 위임해 한국어로 이어서 완료하세요."],
  });
  updateSessionState(sessionId, (prev) => {
    if (prev.languageCanary) prev.languageCanary.status = "drifted";
    prev.canaryHandoff = { snapshotId: saved.snapshotId, savedAt: new Date().toISOString() };
    return prev;
  }, dataDir);
  return { ok: true, action: "escalated", status: "drifted", snapshotId: saved.snapshotId };
}
