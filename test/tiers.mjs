// hstack 계층형 테스트 러너: fast / full / fault
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(TEST_DIR, "..");

const TIERS = {
  fast: [
    "guard-and-host.test.mjs",
    "governance-gate.test.mjs",
    "autonomous-context.test.mjs",
    "tree-receipt.test.mjs",
  ],
  full: [
    "guard-and-host.test.mjs",
    "governance-gate.test.mjs",
    "autonomous-context.test.mjs",
    "tree-receipt.test.mjs",
    "setup-and-fault.test.mjs",
  ],
  fault: [
    "setup-and-fault.test.mjs",
  ],
};

const tier = process.argv[2] || "fast";
const files = TIERS[tier];
if (!files) {
  console.error(`지원하지 않는 티어: ${tier} (fast | full | fault)`);
  process.exit(2);
}

const env = { ...process.env };
delete env.PLUGIN_DATA;
if (tier === "fault") env.HSTACK_FAULT_ONLY = "1";

const args = ["--test", ...files.map((f) => join(TEST_DIR, f))];
const res = spawnSync(process.execPath, args, { cwd: ROOT, env, stdio: "inherit" });
process.exit(res.status ?? 1);
