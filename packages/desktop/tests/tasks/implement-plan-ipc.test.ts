import { expect, it } from "vitest";
import { ipcInvoke as invoke, setupGoalApp } from "./goal-harness";

it("只实施当前完整方案，原任务保留上下文并固定默认模式，重复提交不重复执行", async () => {
  const app = await setupGoalApp();
  const task = await invoke("start", {
    requestId: "implement-plan",
    projectId: null,
    text: "讨论方案",
    providerProfileId: app.profile.id,
    collaborationMode: "plan",
  });
  await app.reply(
    "讨论方案",
    "示例：\n```xml\n<proposed_plan>\n错误示例\n</proposed_plan>\n```\n<proposed_plan>\n# 正式方案\n执行测试\n</proposed_plan>"
  );
  await app.idle(task.id);
  const messages = invoke("messages", task.id)
    .filter((i: any) => i.kind === "message")
    .map((i: any) => i.message);
  const proposal = messages.at(-1);
  await invoke("implementPlan", task.id, proposal.id);
  await expect(invoke("implementPlan", task.id, proposal.id)).rejects.toThrow();
  const round = await app.holdWhere((text) => text.includes("正式方案"));
  expect(round.lastUserText).toContain("执行测试");
  expect(round.lastUserText).not.toContain("错误示例");
  expect(JSON.stringify(round.body)).toContain("讨论方案");
  const sent = invoke("messages", task.id)
    .filter((i: any) => i.kind === "message")
    .at(-1).message;
  expect(sent.collaborationMode).toBe("default");
  round.write("已实施");
  round.finish();
  await app.idle(task.id);
}, 15000);

it("用户修订与未闭合方案立即作废旧方案，启动失败可重试，重启仍可审阅实施", async () => {
  let app = await setupGoalApp();
  const task = await invoke("start", {
    requestId: "revision-plan",
    projectId: null,
    text: "方案一",
    providerProfileId: app.profile.id,
    collaborationMode: "plan",
  });
  await app.reply("方案一", "<proposed_plan>\n旧方案\n</proposed_plan>");
  await app.idle(task.id);
  const proposalId = () =>
    invoke("messages", task.id)
      .filter(
        (i: any) => i.kind === "message" && i.message.role === "assistant"
      )
      .at(-1).message.id;
  const old = proposalId();
  await invoke(
    "send",
    task.id,
    "修改范围",
    app.profile.id,
    undefined,
    undefined,
    undefined,
    undefined,
    "plan"
  );
  await app.reply(
    "修改范围",
    "<proposed_plan>\n完整修订\n</proposed_plan>\n<proposed_plan>\n还未写完"
  );
  await app.idle(task.id);
  await expect(invoke("implementPlan", task.id, old)).rejects.toThrow("方案");
  await expect(invoke("implementPlan", task.id, proposalId())).rejects.toThrow(
    "方案"
  );
  await invoke(
    "send",
    task.id,
    "完成修订",
    app.profile.id,
    undefined,
    undefined,
    undefined,
    undefined,
    "plan"
  );
  await app.reply("完成修订", "<proposed_plan>\n最终修订\n</proposed_plan>");
  await app.idle(task.id);
  const latest = proposalId();
  app = app.killAndRestart();
  const gate = app.armProfileGate();
  const attempt = invoke("implementPlan", task.id, latest);
  await gate.reached;
  await invoke(
    "send",
    task.id,
    "再讨论",
    app.profile.id,
    undefined,
    undefined,
    undefined,
    undefined,
    "plan"
  );
  gate.release();
  await expect(attempt).rejects.toThrow();
  await app.reply("再讨论", "<proposed_plan>\n重试方案\n</proposed_plan>");
  await app.idle(task.id);
  await invoke("implementPlan", task.id, proposalId());
  const round = await app.holdWhere((text) => text.includes("重试方案"));
  round.write("完成");
  round.finish();
  await app.idle(task.id);
}, 15000);

it("实施启动失败保留计划模式和方案，释放并发名额后可重试，跨任务方案拒绝", async () => {
  const app = await setupGoalApp({ concurrencyLimit: () => 1 });
  const task = await invoke("start", {
    requestId: "retry-plan",
    projectId: null,
    text: "待实施",
    providerProfileId: app.profile.id,
    collaborationMode: "plan",
  });
  await app.reply("待实施", "<proposed_plan>\n可重试方案\n</proposed_plan>");
  await app.idle(task.id);
  const proposal = invoke("messages", task.id)
    .filter((i: any) => i.kind === "message")
    .at(-1).message;
  const other = await app.newTask("busy-plan");
  await invoke("send", other.id, "占用名额", app.profile.id);
  const blocker = await app.hold("占用名额");
  await expect(invoke("implementPlan", task.id, proposal.id)).rejects.toThrow(
    "并发"
  );
  await expect(
    invoke("implementPlan", other.id, proposal.id)
  ).rejects.toThrow();
  expect(app.userTexts(task.id)).toEqual(["待实施"]);
  blocker.write("释放");
  blocker.finish();
  await app.idle(other.id);
  const accepted = await invoke("implementPlan", task.id, proposal.id);
  expect(accepted.value.preferences.collaborationMode).toBe("default");
  const round = await app.holdWhere((text) => text.includes("可重试方案"));
  round.write("完成");
  round.finish();
  await app.idle(task.id);
}, 15000);
