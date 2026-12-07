// E2E 模型管理重构（ADR 0045，票 06）：
// 覆盖预设画廊新建 → 第 1 步掩码 API Key 与草稿 GET /models（含 404 非阻断与正常拉取）
// → 第 2 步搜索勾选 + 非对话过滤 + 手动添加 + 显示名/单模型窗口 + 设为首位 + 单模型探针
// → 落盘加密且不存未勾选项 → 卡片测连与重启保留 → 工作台 ModelThinkingSelect 以显示名呈现
// 且真实对话请求发送原始模型 ID。
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import {
  assert,
  closeApp,
  launchApp,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

async function main() {
  const receivedModels = [];
  let sawModelsAuth = null;

  const { server, port } = await startMockProvider(
    (ctx, { body }) => {
      const payload = JSON.parse(body);
      if (payload.stream === false) {
        if (payload.model === "missing-model") {
          ctx.res.writeHead(404, { "content-type": "application/json" });
          ctx.res.end(
            JSON.stringify({
              error: { message: "The model `missing-model` does not exist" },
            })
          );
          return;
        }
        ctx.respondJson({
          id: "chatcmpl-probe",
          object: "chat.completion",
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        });
        return;
      }
      receivedModels.push(payload.model);
      ctx.textRound("已使用真实模型 ID 完成回复");
    },
    (req, res) => {
      if (req.method === "GET" && req.url === "/no-models/v1/models") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Not Found" } }));
        return true;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        sawModelsAuth = req.headers["authorization"] ?? null;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "anthropic/claude-opus-4-6", owned_by: "anthropic" },
              { id: "gpt-5.4", owned_by: "openai" },
              { id: "text-embedding-3-large", owned_by: "openai" },
            ],
          })
        );
        return true;
      }
      return false;
    }
  );

  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-model-mgmt-"));
  mkdirSync(join(homeDir, "workspace"), { recursive: true });
  const secretKey = "sk-e2e-model-management-secret";

  let app;
  try {
    const first = await launchApp({ homeDir });
    app = first.app;
    let window = first.window;

    // 1) 打开设置页：验证独立「模型」分类为默认入口，且 10 项预设画廊可见
    await window.getByTestId("settings-open").click();
    await window.getByTestId("provider-empty-state").waitFor();
    await window.getByTestId("provider-preset-gallery").waitFor();
    const modelsNavText = await window
      .getByTestId("settings-category-models")
      .textContent();
    assert(
      modelsNavText?.includes("模型") && !modelsNavText.includes("代理"),
      `左侧导航应为独立「模型」分类，实际：${modelsNavText}`
    );

    // 2) 从预设画廊点选「自定义兼容端点」启动两步抽屉
    await window.getByTestId("provider-preset-custom").click();
    const drawer = window.getByTestId("provider-drawer");
    await drawer.waitFor();

    // 验证 API Key 默认脱敏掩码，显隐切换可用
    const apiKeyInput = drawer.getByTestId("provider-apikey-input");
    assert(
      (await apiKeyInput.getAttribute("type")) === "password",
      "API Key 输入框默认应为 password 掩码"
    );
    await apiKeyInput.fill(secretKey);
    await drawer.getByTestId("provider-apikey-toggle").click();
    assert(
      (await apiKeyInput.getAttribute("type")) === "text",
      "点击显示明文后应切换为 text"
    );
    await drawer.getByTestId("provider-apikey-toggle").click();
    assert(
      (await apiKeyInput.getAttribute("type")) === "password",
      "再次点击应切回 password 掩码"
    );

    await drawer.getByTestId("provider-name-input").fill("聚合网关 E2E");

    // 3) 先验证 404 不支持 /models 时绝不阻断
    await drawer
      .getByTestId("provider-baseurl-input")
      .fill(`http://127.0.0.1:${port}/no-models/v1`);
    await drawer.getByTestId("provider-fetch-models").click();
    const fetchErr = drawer.getByTestId("provider-fetch-error");
    await fetchErr.waitFor();
    assert(
      (await fetchErr.textContent())?.includes("404"),
      "404 端点应明确展示 404 分类错误"
    );
    await drawer.getByTestId("provider-fetch-skip-step2").click();
    await drawer.getByTestId("provider-manual-input").waitFor();

    // 4) 切回第 1 步改为正常端点并拉取远端模型目录
    await drawer.getByTestId("provider-drawer-step-1").click();
    await drawer
      .getByTestId("provider-baseurl-input")
      .fill(`http://127.0.0.1:${port}/v1`);
    await drawer.getByTestId("provider-fetch-models").click();
    const fetchOk = drawer.getByTestId("provider-fetch-success");
    await fetchOk.waitFor();
    assert(
      (await fetchOk.textContent())?.includes("3 个远端模型"),
      "拉取成功应展示发现模型数量"
    );
    assert(
      sawModelsAuth === `Bearer ${secretKey}`,
      "GET /models 应携带草稿态 Bearer API Key"
    );
    await drawer.getByTestId("provider-fetch-go-step2").click();

    // 5) 第 2 步：非对话过滤 + 关键词搜索勾选 + 手动添加 + 设为首位 + 别名与单模型窗口 + 单模型探针
    await drawer.getByTestId("provider-remote-candidates").waitFor();
    assert(
      (await drawer
        .getByTestId("provider-remote-candidate-text-embedding-3-large")
        .count()) === 0,
      "默认应隐藏非对话模型 text-embedding-3-large"
    );
    await drawer.getByTestId("provider-remote-hide-nonchat").click();
    await drawer
      .getByTestId("provider-remote-candidate-text-embedding-3-large")
      .waitFor();
    await drawer.getByTestId("provider-remote-hide-nonchat").click();

    await drawer.getByTestId("provider-remote-search").fill("claude");
    await drawer
      .getByTestId("provider-remote-candidate-anthropic/claude-opus-4-6")
      .click();

    // 手动批量添加两个模型（含一个会触发 404 的 missing-model）
    await drawer
      .getByTestId("provider-manual-input")
      .fill("custom-fast, missing-model");
    await drawer.getByTestId("provider-manual-add").click();

    // 对 missing-model 发探针测连 → 404 错误提示 → 移除
    await drawer.getByTestId("provider-model-probe-missing-model").click();
    const badProbe = drawer.getByTestId(
      "provider-model-probe-result-missing-model"
    );
    await badProbe.waitFor();
    assert(
      (await badProbe.textContent())?.includes("404"),
      "不存在的模型探针应展示 404 分类错误"
    );
    await drawer.getByTestId("provider-model-remove-missing-model").click();

    // 将 custom-fast 移到首位再把 claude-opus-4-6 设为首位，验证排序交互
    await drawer.getByTestId("provider-model-promote-custom-fast").click();
    await drawer
      .getByTestId("provider-model-promote-anthropic/claude-opus-4-6")
      .click();

    // 配置显示名与单模型上下文窗口
    await drawer
      .getByTestId("provider-model-displayname-anthropic/claude-opus-4-6")
      .fill("主力 Opus");
    await drawer
      .getByTestId("provider-model-window-anthropic/claude-opus-4-6")
      .fill("256000");

    // 对 claude-opus-4-6 发单模型探针 → 成功耗时
    await drawer
      .getByTestId("provider-model-probe-anthropic/claude-opus-4-6")
      .click();
    const okProbe = drawer.getByTestId(
      "provider-model-probe-result-anthropic/claude-opus-4-6"
    );
    await okProbe.waitFor();
    assert(
      (await okProbe.textContent())?.includes("ms"),
      "可用模型探针应展示成功耗时"
    );

    // 保存并校验落盘形态（无明文 Key、只存已勾选模型、不存未勾选的 gpt-5.4 / embedding）
    await drawer.getByTestId("provider-drawer-save").click();
    await drawer.waitFor({ state: "hidden" });

    const cardWall = window.getByTestId("provider-card-wall");
    await cardWall.getByText("聚合网关 E2E", { exact: true }).waitFor();
    await cardWall.getByText("主力 Opus", { exact: true }).waitFor();
    await cardWall.getByText("256K", { exact: true }).waitFor();

    const storedRaw = readFileSync(
      join(homeDir, "provider-profiles.json"),
      "utf8"
    );
    assert(
      !storedRaw.includes(secretKey),
      "provider-profiles.json 不得含明文 Key"
    );
    assert(
      !storedRaw.includes("gpt-5.4") &&
        !storedRaw.includes("text-embedding-3-large"),
      "未勾选的远端模型不得写入 provider-profiles.json"
    );

    // 6) 卡片一键测连
    const profiles = await window.evaluate(() =>
      window.codexlike.providerProfiles.list()
    );
    const savedId = profiles[0]?.id;
    assert(savedId, "已保存的 Profile 必须有稳定 ID");
    await window.getByTestId(`provider-card-test-${savedId}`).click();
    const cardProbe = window.getByTestId(`provider-card-probe-${savedId}`);
    await cardProbe.waitFor();
    assert(
      (await cardProbe.textContent())?.includes("ms"),
      "卡片一键测连应显示耗时徽标"
    );
    console.log("[e2e] B 方案抽屉全流程与卡片测连验证通过");

    // 7) 返回工作台后重启应用：重进设置页确认卡片、别名、窗口与加密 Key 完整保留
    await window.getByTestId("settings-back").click();
    await closeApp(app);
    app = null;
    const second = await launchApp({ homeDir });
    app = second.app;
    window = second.window;

    await window.getByTestId("settings-open").click();
    const restartedWall = window.getByTestId("provider-card-wall");
    await restartedWall.getByText("聚合网关 E2E", { exact: true }).waitFor();
    await restartedWall.getByText("主力 Opus", { exact: true }).waitFor();
    await restartedWall.getByText("256K", { exact: true }).waitFor();
    await window.getByTestId("settings-back").click();

    // 8) 工作台选择器以 displayName 呈现，发消息使用真实模型 ID
    await prepareDraft(window, { approvalMode: "assist" });
    const trigger = window.getByTestId("model-thinking-select");
    await trigger.waitFor();
    const triggerText = await trigger.textContent();
    assert(
      triggerText?.includes("主力 Opus"),
      `工作台选择器应优先显示 displayName，实际：${triggerText}`
    );
    await trigger.click();
    const popover = window.getByTestId("model-thinking-popover");
    await popover.waitFor();
    const optionText = await popover
      .getByTestId(
        `model-thinking-model-option-${savedId}::anthropic/claude-opus-4-6`
      )
      .textContent();
    assert(
      optionText?.includes("主力 Opus") &&
        optionText.includes("anthropic/claude-opus-4-6"),
      `模型选项应同时展示显示名与真实 ID，实际：${optionText}`
    );
    await window.keyboard.press("Escape");
    await popover.waitFor({ state: "hidden" });

    await window.getByTestId("composer-input").fill("验证真实模型 ID 发送");
    await window.getByTestId("composer-send").click();
    await window
      .getByTestId("message-assistant")
      .filter({ hasText: "已使用真实模型 ID 完成回复" })
      .waitFor({ timeout: 20_000 });
    assert(
      receivedModels.length === 1 &&
        receivedModels[0] === "anthropic/claude-opus-4-6",
      `真实发送的 model 应为 anthropic/claude-opus-4-6，实际：${JSON.stringify(receivedModels)}`
    );
    console.log(
      "[e2e] 重启恢复 + 工作台显示名同步 + 真实模型 ID 发送全链路通过"
    );
  } finally {
    await closeApp(app);
    server.close();
    rmSync(homeDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
