// E2E 脚本对齐检查：
// 1. packages/desktop/e2e/*.mjs（除明确豁免的共享工具/辅助脚本）均在 desktop package.json 有独立脚本；
// 2. desktop 与根 package.json 的 test:e2e:* 代理脚本双向对齐；
// 3. 每个场景脚本均接入 test:e2e:all（除明确豁免的打包/人工交互/历史豁免项）。
// 退出码非零即失败，供 pre-commit 使用。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const e2eDir = join("packages", "desktop", "e2e");

// 非独立场景的工具/夹具脚本
const HELPER_FILES = new Set([
  "helpers.mjs",
  "launch-target.mjs",
  "terminal-helpers.mjs",
  "goal-stub.mjs",
  "task-queue-screenshots.mjs",
]);

// 明确不进 test:e2e:all 的场景（打包产物 / 系统键鼠交互 / 人工取证 / 历史暂豁免）
const EXEMPT_FROM_ALL = new Set([
  "packaged.mjs",
  "computer-use.mjs",
  "goal-evidence.mjs",
  "export-markdown.mjs",
  "input-queue.mjs",
  "input-queue-composer.mjs",
  "input-queue-items.mjs",
  "input-queue-pause.mjs",
  "input-queue-restart.mjs",
  "task-queue-restart.mjs",
]);

const rootScripts =
  JSON.parse(readFileSync("package.json", "utf8")).scripts ?? {};
const desktopScripts =
  JSON.parse(readFileSync(join("packages", "desktop", "package.json"), "utf8"))
    .scripts ?? {};

const violations = [];

const desktopE2eKeys = Object.keys(desktopScripts).filter(
  (key) => key.startsWith("test:e2e:") && key !== "test:e2e:all"
);
const rootE2eKeys = Object.keys(rootScripts).filter(
  (key) => key.startsWith("test:e2e:") && key !== "test:e2e:all"
);

for (const key of desktopE2eKeys) {
  if (!(key in rootScripts)) {
    violations.push(
      `[check-e2e-scripts] 根 package.json 缺少代理脚本 "${key}"（desktop package.json 已定义）`
    );
  }
}

for (const key of rootE2eKeys) {
  if (!(key in desktopScripts)) {
    violations.push(
      `[check-e2e-scripts] 根 package.json 存在多余脚本 "${key}"（desktop package.json 未定义）`
    );
  }
}

const mappedFiles = new Set();
for (const [key, command] of Object.entries(desktopScripts)) {
  if (
    key !== "test:e2e" &&
    (!key.startsWith("test:e2e:") || key === "test:e2e:all")
  ) {
    continue;
  }
  const match = String(command).match(/e2e\/([^\s&]+\.mjs)/);
  if (match) mappedFiles.add(match[1]);
}

const e2eFiles = readdirSync(e2eDir)
  .filter((name) => name.endsWith(".mjs") && !HELPER_FILES.has(name))
  .sort();

for (const file of e2eFiles) {
  if (!mappedFiles.has(file)) {
    violations.push(
      `[check-e2e-scripts] ${file} 未在 packages/desktop/package.json 注册 test:e2e:* 脚本`
    );
  }
}

const allCommand = String(desktopScripts["test:e2e:all"] ?? "");
const inAll = new Set(
  [...allCommand.matchAll(/node e2e\/([^\s&]+\.mjs)/g)].map((m) => m[1])
);

for (const file of e2eFiles) {
  if (EXEMPT_FROM_ALL.has(file)) continue;
  if (!inAll.has(file)) {
    violations.push(
      `[check-e2e-scripts] ${file} 未接入 packages/desktop/package.json 的 test:e2e:all（如刻意跳过请显式加入 EXEMPT_FROM_ALL）`
    );
  }
}

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}

console.log(
  `[check-e2e-scripts] OK：${e2eFiles.length} 个 E2E 场景脚本、根/桌面代理与 test:e2e:all 对齐（豁免 ${EXEMPT_FROM_ALL.size} 个）`
);
