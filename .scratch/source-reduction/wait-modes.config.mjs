// 一次性验收脚本的 vitest 配置（ADR 0042 票 05）。
// 不进入产品包与默认测试 include；从仓库根运行：
//   pnpm --filter @codexlike/agent-core exec vitest run \
//     --config ../../.scratch/source-reduction/wait-modes.config.mjs
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export default {
  root: resolve(here, "../.."),
  test: {
    include: [".scratch/source-reduction/wait-modes.acceptance.test.ts"],
    testTimeout: 60_000,
  },
};
