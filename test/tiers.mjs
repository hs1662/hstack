// hstack 계층형 테스트 러너: fast / full / fault
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(TEST_DIR, "..");
const TIERS = {
  fast: ["core-and-property.test.mjs", "gate-and-receipt.test.mjs", "native-and-loop2.test.mjs", "ulw-dag.test.mjs"],
  full: ["core-and-property.test.mjs", "gate-and-receipt.test.mjs", "native-and-loop2.test.mjs", "ulw-dag.test.mjs", "setup-and-fault.test.mjs"],
  fault: ["setup-and-fault.test.mjs", "ulw-dag.test.mjs"],
};
export const HOST_ISOLATION_ENV_KEYS = Object.freeze([
  "PLUGIN_DATA", "PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA",
  "AGY_PLUGIN_DATA", "HSTACK_DATA_DIR", "HSTACK_HOST", "HSTACK_CONVERSATION_ID",
  "HSTACK_CWD", "HSTACK_TRANSCRIPT_PATH", "HSTACK_LOOP2_DEPTH", "HSTACK_NATIVE_GATE",
  "HSTACK_NATIVE_BIN", "HSTACK_NATIVE_VERIFY_TIMEOUT_MS", "HSTACK_VERIFY_TIMEOUT_MS",
  "HSTACK_QUOTA_MIN_PCT", "HSTACK_IN_NATIVE_VERIFY", "HSTACK_PROSE_MODE", "HSTACK_HAM_MODE",
]);
export function scrubHostEnv(targetEnv = process.env) {
  for (const key of HOST_ISOLATION_ENV_KEYS) delete targetEnv[key];
  return targetEnv;
}
if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tier = process.argv[2] || "fast";
  const files = TIERS[tier];
  if (!files) { console.error(`지원하지 않는 티어: ${tier}`); process.exit(2); }
  const env = scrubHostEnv({ ...process.env });
  if (tier === "fault") env.HSTACK_FAULT_ONLY = "1";
  const res = spawnSync(process.execPath, ["--test", ...files.map((f) => join(TEST_DIR, f))], { cwd: ROOT, env, stdio: "inherit" });
  process.exit(res.status ?? 1);
}
