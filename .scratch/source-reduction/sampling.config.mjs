// 一次性 A/B 抽样脚本的 vitest 配置（ADR 0042 票 05）。
// 不进入产品包与默认测试 include；从仓库根运行：
//   pnpm --filter @codexlike/agent-core exec vitest run \
//     --config ../../.scratch/source-reduction/sampling.config.mjs
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// `ai` 是 agent-core 的依赖（pnpm 严格布局下 .scratch 自身解析不到）：
// 借 agent-core 的 package.json 解析到真实文件再别名回测试脚本。
const agentCoreRequire = createRequire(
  resolve(here, "../../packages/agent-core/package.json")
);

export default {
  root: resolve(here, "../.."),
  resolve: {
    alias: {
      "ai/test": agentCoreRequire.resolve("ai/test"),
    },
  },
  test: {
    include: [".scratch/source-reduction/sampling.stats.test.ts"],
    testTimeout: 120_000,
  },
};
