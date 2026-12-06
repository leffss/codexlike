import { expect, it, vi, afterEach } from "vitest";
const state = vi.hoisted(() => ({
  supported: true,
  throwAt: "",
  instances: [] as {
    listeners: Map<string, (...args: any[]) => void>;
    closed: boolean;
    removed: boolean;
  }[],
}));
vi.mock("electron", () => ({
  Notification: class {
    static isSupported() {
      return state.supported;
    }
    listeners = new Map<string, (...args: any[]) => void>();
    closed = false;
    removed = false;
    constructor() {
      if (state.throwAt === "constructor") throw new Error("construct");
      state.instances.push(this);
    }
    on(name: string, listener: (...args: any[]) => void) {
      this.listeners.set(name, listener);
    }
    show() {
      if (state.throwAt === "show") throw new Error("show");
    }
    removeAllListeners() {
      this.removed = true;
      this.listeners.clear();
    }
    close() {
      this.closed = true;
    }
  },
}));
import { createNativeNotificationAdapter } from "../../src/notifications/native-adapter";
afterEach(() => {
  state.supported = true;
  state.throwAt = "";
  state.instances = [];
  vi.unstubAllGlobals();
});
it("异步原生失败与诊断故障隔离，关闭后回调失效", () => {
  vi.stubGlobal("process", { platform: "win32" });
  const adapter = createNativeNotificationAdapter(() => {
    throw new Error("diagnostic unavailable");
  });
  const click = vi.fn();
  const dispose = adapter.send({
    title: "task",
    body: "需要回应",
    silent: true,
    click,
  });
  const instance = state.instances[0]!;
  expect(() =>
    instance.listeners.get("failed")?.({}, "native failure")
  ).not.toThrow();
  dispose?.();
  expect(instance.closed && instance.removed).toBe(true);
});
it("原生show抛错仍清理本次实例，不留下可点击的失效监听", () => {
  vi.stubGlobal("process", { platform: "win32" });
  state.throwAt = "show";
  const adapter = createNativeNotificationAdapter(() => {});
  expect(() =>
    adapter.send({ title: "task", body: "异常停止", silent: true, click() {} })
  ).toThrow("show");
  expect(state.instances[0]!.closed && state.instances[0]!.removed).toBe(true);
});
it.each(["constructor", "show"])(
  "%s同步失败由宿主隔离，不伪装已送达",
  (failure) => {
    vi.stubGlobal("process", { platform: "win32" });
    state.throwAt = failure;
    const errors: string[] = [];
    const adapter = createNativeNotificationAdapter((message) =>
      errors.push(message)
    );
    expect(() =>
      adapter.send({
        title: "task",
        body: "执行结束",
        silent: true,
        click() {},
      })
    ).toThrow();
    expect(errors).toEqual([]);
  }
);
it("不支持时只有可检测原因，没有送达回执或重试", () => {
  vi.stubGlobal("process", { platform: "win32" });
  state.supported = false;
  const errors: string[] = [];
  createNativeNotificationAdapter((message) => errors.push(message)).send({
    title: "task",
    body: "执行结束",
    silent: true,
    click() {},
  });
  expect(errors).toEqual(["当前环境不支持 Windows 系统通知"]);
  expect(state.instances).toHaveLength(0);
});
