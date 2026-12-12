// 계층 2 거버넌스: genius-harness 정적 Go 로컬 검증 브리지 (약관 제6조 준수: verify / quota --json / doctor --root 전용, 0-의존성 폴백)
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConst, existsSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { cleanGitEnv, defaultDataDir, ensureDir, hasUnsafePathSymlink, isSymlink, openNoFollowRead, runGit, runSubprocessAsync, safeParseJson, withFileLock, writeFileAtomic } from "../core/io.mjs";

export const DEFAULT_NATIVE_BIN_PATH = join(homedir(), ".local", "bin", "genius-harness");
export const NATIVE_EXIT_CODE_TREE_MUTATED = 86;
export const DEFAULT_QUOTA_FLOOR_PCT = 10;
export const DEFAULT_NATIVE_VERIFY_TIMEOUT_MS = 120_000;
export const MAX_NATIVE_VERIFY_TIMEOUT_MS = 900_000;
export const DEFAULT_MONITORED_QUOTA_BUCKETS = Object.freeze(["gemini-5h", "gemini-weekly", "3p-weekly"]);
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export function resolveBucketForModelFamily(family, quotaReport = null) {
  const fam = String(family ?? "").trim().toLowerCase();
  const buckets = quotaReport?.buckets ?? quotaReport?.quota_remaining_pct ?? {};
  const floor = Number(quotaReport?.floorPct ?? DEFAULT_QUOTA_FLOOR_PCT);
  const keys = fam === "google" ? ["gemini-5h", "gemini-weekly"] : ["3p-5h", "3p-weekly"];
  const matched = {};
  let lowest = null;
  for (const k of keys) {
    if (Object.hasOwn(buckets, k) && Number.isFinite(Number(buckets[k]))) {
      const val = Number(buckets[k]);
      matched[k] = val;
      if (lowest === null || val < lowest) lowest = val;
    }
  }
  return { family: fam, keys, buckets: matched, lowestPct: lowest, low: lowest !== null && lowest <= floor };
}
const HEAVY_SUITE_RE = /\b(?:tiers\.mjs\s+(?:full|fault)|test:full|test:all|test:e2e|playwright\s+test|cargo\s+test|go\s+test\s+\.\/\.\.\.|mvn\s+test|gradle\s+test)\b/i;

export function resolveNativeGateMode(env = process.env, config = {}) {
  const e = String(env?.HSTACK_NATIVE_GATE ?? "").trim().toLowerCase();
  if (e === "0" || e === "false" || e === "off") return "off";
  if (e === "1" || e === "true" || e === "force") return "force";
  if (e === "auto") return "auto";
  const c = String(config?.nativeGate ?? "").trim().toLowerCase();
  return (c === "0" || c === "false" || c === "off") ? "off" : ((c === "1" || c === "true" || c === "force" || c === "always") ? "force" : "auto");
}
function isSafeBin(p) {
  if (!p || typeof p !== "string") return false;
  const abs = resolve(p);
  if (hasUnsafePathSymlink(abs)) return false;
  try { const st = lstatSync(abs); if (!st.isFile() || st.isSymbolicLink()) return false; accessSync(abs, fsConst.X_OK); return true; } catch { return false; }
}
export function resolveNativeHarnessBinary(env = process.env, config = {}) {
  const mode = resolveNativeGateMode(env, config);
  if (mode === "off") return { available: false, path: null, mode, reason: "disabled_by_env" };
  const exp = typeof env?.HSTACK_NATIVE_BIN === "string" ? env.HSTACK_NATIVE_BIN.trim() : "";
  if (exp) return isAbsolute(exp) && isSafeBin(exp) ? { available: true, path: resolve(exp), mode, source: "env" } : { available: false, path: null, mode, reason: "explicit_bin_unavailable" };
  for (const d of String(env?.PATH ?? "").split(delimiter)) {
    const t = d.trim();
    if (t && isAbsolute(t) && isSafeBin(join(t, "genius-harness"))) return { available: true, path: resolve(join(t, "genius-harness")), mode, source: "path" };
  }
  if (env?.HSTACK_NO_DEFAULT_NATIVE_BIN !== "1" && isSafeBin(DEFAULT_NATIVE_BIN_PATH)) return { available: true, path: DEFAULT_NATIVE_BIN_PATH, mode, source: "default" };
  return { available: false, path: null, mode, reason: "binary_not_found" };
}
const parsePosTimeout = (v) => ((typeof v === "number" || typeof v === "string") && String(v).trim() !== "" && Number.isFinite(Number(v)) && Number(v) >= 1000 ? Math.floor(Number(v)) : null);
export function resolveNativeVerifyTimeoutMs({ commands = [], baseRef = "", explicitTimeoutMs = null, env = process.env, config = {} } = {}) {
  const clamp = (ms) => Math.min(MAX_NATIVE_VERIFY_TIMEOUT_MS, Math.max(1000, Math.floor(ms)));
  const direct = parsePosTimeout(explicitTimeoutMs) ?? parsePosTimeout(env?.HSTACK_NATIVE_VERIFY_TIMEOUT_MS) ?? parsePosTimeout(config?.nativeVerifyTimeoutMs);
  if (direct !== null) return clamp(direct);
  const perCmd = parsePosTimeout(env?.HSTACK_VERIFY_TIMEOUT_MS) ?? DEFAULT_NATIVE_VERIFY_TIMEOUT_MS;
  const segs = (Array.isArray(commands) ? commands : [commands]).flatMap((c) => String(c ?? "").split(/\s*&&\s*/)).map((s) => s.trim()).filter((s) => s && !/^cd\s+/i.test(s));
  const single = (segs.length ? segs : [""]).reduce((sum, s) => sum + (HEAVY_SUITE_RE.test(s) ? Math.max(150_000, perCmd) : perCmd), 0);
  return clamp(single * (typeof baseRef === "string" && baseRef.trim() ? 2 : 1));
}
export function ensureNativeHmacSecret(dataDir = defaultDataDir()) {
  const rd = resolve(dataDir);
  if (hasUnsafePathSymlink(rd)) throw new Error(`심볼릭 링크 네이티브 데이터 디렉터리 금지: ${rd}`);
  const dir = ensureDir(rd, 0o700), keyPath = join(dir, "native-hmac.key"), lockPath = join(dir, ".native-hmac.lock");
  if (isSymlink(keyPath) || isSymlink(lockPath)) throw new Error(`심볼릭 링크 HMAC 키 경로 금지: ${keyPath}`);
  const fast = openNoFollowRead(keyPath, 4096);
  if (fast && fast.trim().length >= 32) return fast.trim();
  return withFileLock(lockPath, () => {
    const cur = openNoFollowRead(keyPath, 4096);
    if (cur && cur.trim().length >= 32) return cur.trim();
    const secret = randomBytes(32).toString("hex");
    try { writeFileSync(keyPath, `${secret}\n`, { flag: "wx", mode: 0o600 }); } catch { writeFileAtomic(keyPath, `${secret}\n`, 0o600); }
    return secret;
  }, { timeoutMs: 2000, staleMs: 15000 });
}
export function resolveSafeBaseRefForNative(cwd, baseline = null) {
  const mh = typeof baseline?.matchedHead === "string" ? baseline.matchedHead.trim() : "";
  if (mh && SHA_RE.test(mh) && runGit(cwd, ["cat-file", "-e", `${mh}^{commit}`]).ok) {
    const cur = runGit(cwd, ["rev-parse", "--verify", "HEAD"]), st = runGit(cwd, ["status", "--porcelain"]);
    if ((cur.ok && cur.stdout.trim() !== mh) || (st.ok && st.stdout.trim() !== "")) return mh;
  }
  return runGit(cwd, ["rev-parse", "--verify", "HEAD"]).ok ? "HEAD" : "";
}
function buildInvocation({ cwd, commands, baseRef, dataDir, env, allowTestMutation, allowUnstructured, restoreOnContaminate, writeScope = [], protectedTests = [] }) {
  const wd = resolve(cwd), td = resolve(dataDir);
  if (hasUnsafePathSymlink(wd) || hasUnsafePathSymlink(td)) throw new Error("심볼릭 링크 경로는 허용되지 않습니다.");
  const stateDb = join(ensureDir(td, 0o700), "native-state.db");
  if (isSymlink(stateDb)) throw new Error("심볼릭 링크 상태 DB 경로는 허용되지 않습니다.");
  const args = ["verify", "--workdir", wd, "--state-db", stateDb, "--hmac-secret-env", "HSTACK_NATIVE_HMAC_SECRET"];
  for (const c of commands) args.push("--verify-cmd", c);
  if (baseRef?.trim()) args.push("--base-ref", baseRef.trim());
  for (const ws of Array.isArray(writeScope) ? writeScope : []) if (String(ws ?? "").trim()) args.push("--write-scope", String(ws).trim());
  for (const pt of Array.isArray(protectedTests) ? protectedTests : []) if (String(pt ?? "").trim()) args.push("--protected-tests", String(pt).trim());
  if (allowTestMutation) args.push("--allow-test-mutation");
  if (allowUnstructured) args.push("--allow-unstructured");
  if (restoreOnContaminate && SHA_RE.test(restoreOnContaminate.trim())) args.push("--restore-on-contaminate", restoreOnContaminate.trim());
  const childEnv = cleanGitEnv(env); delete childEnv.NODE_TEST_CONTEXT;
  childEnv.HSTACK_NATIVE_HMAC_SECRET = ensureNativeHmacSecret(td); childEnv.HSTACK_IN_NATIVE_VERIFY = "1";
  return { args, childEnv, wd };
}
function parseVerifyRes(res) {
  const code = res?.status ?? (res?.error ? 1 : 0), p = safeParseJson(String(res?.stdout ?? "").trim(), null);
  const obj = p && typeof p === "object" && !Array.isArray(p) ? p : null;
  if (!res?.error && !res?.signal && code === 0 && obj?.gate_verified === true && obj.receipt && !Array.isArray(obj.receipt)) {
    const r = obj.receipt;
    return { executed: true, available: true, passed: true, exitCode: 0, failureKind: null, rule: null, error: "", nativeReceipt: { backend: "genius-harness", gate: String(obj.gate ?? "GateTestVerified"), receiptId: String(r.receipt_id ?? ""), treePre: String(r.tree_sha_pre ?? ""), treePost: String(r.tree_sha_post ?? ""), gitHead: String(r.git_head ?? ""), policyHash: String(r.policy_hash ?? ""), diffGuardClean: Boolean(r.diff_guard_clean), revertProved: Boolean(r.revert_proved), receiptHash: String(r.seal_hmac_sha256 ?? "") } };
  }
  const err = String(obj?.error || res?.stderr?.trim() || res?.error?.message || `genius-harness verify 실패(exit=${code})`).trim();
  const effCode = Number(obj?.exit_code) || code || 1, low = err.toLowerCase();
  let failureKind = "verify_command_failed", rule = "R7";
  if (effCode === NATIVE_EXIT_CODE_TREE_MUTATED || low.includes("tree_pre=") || low.includes("tree mutated")) { failureKind = "tree_mutated_exit_86"; rule = "R6"; }
  else if (res?.timedOut || res?.error?.code === "ETIMEDOUT") failureKind = "verify_timeout";
  else if (low.includes("revert proof failed")) failureKind = "revert_proof_failed";
  else if (low.includes("reward hacking") || low.includes("skip injection") || low.includes("assertions decreased") || low.includes("was deleted")) failureKind = "reward_hacking_detected";
  return { executed: true, available: true, passed: false, exitCode: effCode, failureKind, rule, error: err.slice(0, 600), nativeReceipt: null };
}
export const formatNativeFailureMessage = (r) => (!r || r.passed ? "" : (r.failureKind === "tree_mutated_exit_86" ? `네이티브 검증(Exit 86) 중 작업 트리 변조 탐지: ${r.error}` : (r.failureKind === "revert_proof_failed" ? `네이티브 Red-Green RevertProof 실패: ${r.error}` : (r.failureKind === "reward_hacking_detected" ? `네이티브 보상해킹 스캐너 차단: ${r.error}` : (r.failureKind === "verify_timeout" ? `네이티브 검증 타임아웃 초과(${r.timeoutMs}ms): ${r.error}` : `네이티브 검증 실패(exit=${r.exitCode}): ${r.error}`)))));
function preflightVerify(opts) {
  const { env = process.env, config = {}, commands = [] } = opts, mode = resolveNativeGateMode(env, config);
  if (mode === "off") return { early: { executed: false, skipped: true, available: false, passed: true, mode, reason: "disabled_by_env" } };
  if (env?.HSTACK_IN_NATIVE_VERIFY === "1") return { early: mode === "force" ? { executed: false, skipped: false, available: true, passed: false, mode, exitCode: 1, failureKind: "native_reentrant_blocked", rule: "R6", error: "강제 모드에서 재진입 가드 우회 불가" } : { executed: false, skipped: true, available: true, passed: true, mode, reason: "reentrant_guard" } };
  const bin = resolveNativeHarnessBinary(env, config);
  if (!bin.available) return { early: mode === "force" ? { executed: false, skipped: false, available: false, passed: false, mode, exitCode: 1, failureKind: "native_binary_missing", rule: "R6", error: `genius-harness 바이너리 없음(${bin.reason})` } : { executed: false, skipped: true, available: false, passed: true, mode, reason: bin.reason } };
  const cleanCmds = (Array.isArray(commands) ? commands : [commands]).map((c) => String(c ?? "").trim()).filter(Boolean);
  if (!cleanCmds.length) return { early: { executed: false, skipped: true, available: true, passed: true, mode, reason: "no_verify_commands" } };
  try {
    const inv = buildInvocation({ cwd: opts.cwd, commands: cleanCmds, baseRef: opts.baseRef ?? "", dataDir: opts.dataDir ?? defaultDataDir(), env, allowTestMutation: opts.allowTestMutation ?? true, allowUnstructured: opts.allowUnstructured ?? true, restoreOnContaminate: opts.restoreOnContaminate ?? "", writeScope: opts.writeScope ?? [], protectedTests: opts.protectedTests ?? [] });
    const timeoutMs = resolveNativeVerifyTimeoutMs({ commands: cleanCmds, baseRef: opts.baseRef ?? "", explicitTimeoutMs: opts.timeoutMs ?? null, env, config });
    return { bin, inv, mode, timeoutMs };
  } catch (err) { return { early: { executed: false, skipped: false, available: true, passed: false, mode, exitCode: 1, failureKind: "native_setup_error", rule: "R6", error: String(err?.message ?? err).slice(0, 300) } }; }
}
export function runNativeVerify(opts = {}) {
  const prep = preflightVerify(opts);
  if (prep.early) return prep.early;
  const res = spawnSync(prep.bin.path, prep.inv.args, { cwd: prep.inv.wd, env: prep.inv.childEnv, encoding: "utf8", timeout: prep.timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  return { ...parseVerifyRes(res), mode: prep.mode, binaryPath: prep.bin.path, timeoutMs: prep.timeoutMs };
}
export async function runNativeVerifyAsync(opts = {}) {
  const prep = preflightVerify(opts);
  if (prep.early) return prep.early;
  const res = await runSubprocessAsync(prep.bin.path, prep.inv.args, { cwd: prep.inv.wd, env: prep.inv.childEnv, timeout: prep.timeoutMs, maxBuffer: 8 * 1024 * 1024, signal: opts.signal ?? null });
  return { ...parseVerifyRes(res), mode: prep.mode, binaryPath: prep.bin.path, timeoutMs: prep.timeoutMs };
}
export function evaluateQuotaReport(report, { minRemainingPct = DEFAULT_QUOTA_FLOOR_PCT, monitoredBuckets = DEFAULT_MONITORED_QUOTA_BUCKETS } = {}) {
  const floor = Math.max(0, Math.min(100, Number.isFinite(Number(minRemainingPct)) && String(minRemainingPct ?? "").trim() !== "" ? Number(minRemainingPct) : DEFAULT_QUOTA_FLOOR_PCT));
  const buckets = Object.create(null);
  for (const [k, v] of Object.entries(report?.quota_remaining_pct ?? {})) if (Number.isFinite(Number(v))) buckets[k] = Number(v);
  for (const g of Array.isArray(report?.groups) ? report.groups : []) for (const b of Array.isArray(g?.buckets) ? g.buckets : []) if (b?.id && Number.isFinite(Number(b.remaining_pct)) && !Object.hasOwn(buckets, b.id)) buckets[b.id] = Number(b.remaining_pct);
  const lowBuckets = monitoredBuckets.filter((id) => Object.hasOwn(buckets, id) && buckets[id] <= floor).map((id) => ({ id, remainingPct: buckets[id] }));
  return { floorPct: floor, buckets, lowBuckets, exhausted: lowBuckets.length > 0 };
}
export async function probeNativeQuotaAsync({ env = process.env, config = {}, timeoutMs = 8000, minRemainingPct = null, signal = null } = {}) {
  const floor = minRemainingPct ?? (env?.HSTACK_QUOTA_MIN_PCT ?? DEFAULT_QUOTA_FLOOR_PCT);
  const bin = resolveNativeHarnessBinary(env, config);
  if (!bin.available) return { available: false, skipped: true, ok: true, exhausted: false, floorPct: Number(floor) || DEFAULT_QUOTA_FLOOR_PCT, buckets: {}, lowBuckets: [] };
  const res = await runSubprocessAsync(bin.path, ["quota", "--json"], { env: cleanGitEnv(env), timeout: timeoutMs, maxBuffer: 1024 * 1024, signal });
  const parsed = !res.error && res.status === 0 ? safeParseJson(res.stdout.trim(), null) : null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { available: true, skipped: false, probeFailed: true, ok: true, exhausted: false, floorPct: Number(floor) || DEFAULT_QUOTA_FLOOR_PCT, buckets: {}, lowBuckets: [] };
  const ev = evaluateQuotaReport(parsed, { minRemainingPct: floor });
  return { available: true, skipped: false, probeFailed: false, ok: !ev.exhausted, ...ev };
}
export function runNativeDoctor({ root = process.cwd(), env = process.env, config = {}, timeoutMs = 2000 } = {}) {
  const bin = resolveNativeHarnessBinary(env, config);
  if (!bin.available) return { available: false, skipped: true, passed: true, layer1Tokens: 0, violations: [], reason: bin.reason };
  const rr = resolve(root || process.cwd());
  if (hasUnsafePathSymlink(rr) || !existsSync(rr) || !statSync(rr).isDirectory()) return { available: true, skipped: true, passed: true, layer1Tokens: 0, violations: [] };
  const res = spawnSync(bin.path, ["doctor", "--root", rr], { env: cleanGitEnv(env), encoding: "utf8", timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
  const p = safeParseJson(String(res.stdout ?? "").trim(), null);
  if (!p || typeof p !== "object" || Array.isArray(p)) return { available: true, skipped: false, probeFailed: true, passed: true, layer1Tokens: 0, violations: [] };
  const violations = Array.isArray(p.violations) ? p.violations.map(String) : [];
  return { available: true, skipped: false, probeFailed: false, passed: Boolean(p.passed === true && violations.length === 0), layer1Tokens: Number(p.layer1_tokens ?? 0), violationsCount: violations.length, violations };
}
export function formatNativeDoctorDriftNotice(opts = {}) {
  const r = runNativeDoctor(opts);
  return (!r.available || r.skipped || r.probeFailed || r.passed || !r.violations.length) ? null : `[규칙 드리프트 진단] 컨텍스트 예산 초과(layer1=${r.layer1Tokens}t, 위반 ${r.violations.length}건): ${r.violations.slice(0, 3).join("; ")}`;
}
