// 계층 4 Graph: 결정적 factDigest 정본 공식 및 프로비넌스 정규화기
import { canonicalJson, sha256 } from "../core/io.mjs";
export function factDigest(fact) {
  if (!fact || typeof fact !== "object") throw new Error("fact 객체가 필요합니다");
  const norm = {
    claim: String(fact.claim ?? "").trim(),
    evidence: Array.isArray(fact.evidence)
      ? fact.evidence.map((e) => ({
          path: String(e?.path ?? "").replace(/\\/g, "/"),
          startLine: Number.isFinite(Number(e?.startLine)) ? Number(e.startLine) : null,
          endLine: Number.isFinite(Number(e?.endLine)) ? Number(e.endLine) : null,
          sha256: typeof e?.sha256 === "string" ? e.sha256 : null,
        })).sort((a, b) => a.path.localeCompare(b.path) || (a.startLine ?? 0) - (b.startLine ?? 0))
      : [],
    status: String(fact.status ?? "verified"),
    taskId: String(fact.taskId ?? ""),
  };
  return sha256(canonicalJson(norm));
}
export function reduceFacts(facts = []) {
  const byDigest = new Map();
  for (const f of facts) {
    if (!f || typeof f !== "object") continue;
    const d = factDigest(f);
    if (!byDigest.has(d)) byDigest.set(d, { ...f, digest: d });
  }
  const ordered = [...byDigest.values()].sort((a, b) => a.digest.localeCompare(b.digest));
  return {
    count: ordered.length,
    facts: ordered,
    rootDigest: sha256(canonicalJson(ordered.map((x) => x.digest))),
  };
}
