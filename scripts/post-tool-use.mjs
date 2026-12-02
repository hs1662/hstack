// 계층 3 훅: PostToolUse 진입점 (후속 웨이브 확장용 최소 패스스루)
import { fileURLToPath } from "node:url";
import { runHookCli } from "./core/io.mjs";
export function handlePostToolUse() {
  return {};
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runHookCli(() => handlePostToolUse());
}
