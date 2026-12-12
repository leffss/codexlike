import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { listenSafePort } from "./safe-listener.mjs";
afterEach(() => vi.restoreAllMocks());
function socketBoundary(ports: number[]) {
  const server = createServer();
  let index = 0;
  const listen = vi
    .spyOn(server, "listen")
    .mockImplementation((...args: unknown[]) => {
      (args.at(-1) as () => void)();
      return server;
    });
  vi.spyOn(server, "address").mockImplementation(() => ({
    address: "127.0.0.1",
    family: "IPv4",
    port: ports[Math.min(index++, ports.length - 1)]!,
  }));
  const close = vi.spyOn(server, "close").mockImplementation((callback) => {
    callback?.();
    return server;
  });
  return { server, listen, close };
}
it("accepts valid low port 7777 on the first OS listen without a broad lower-bound filter", async () => {
  const { server, listen, close } = socketBoundary([7777, 20000]);
  expect(await listenSafePort(server)).toBe(7777);
  expect(listen).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
});
it("reallocates actual WHATWG blocked port 10080 while accepting the next valid low port", async () => {
  const { server, listen, close } = socketBoundary([10080, 7777, 20000]);
  expect(await listenSafePort(server)).toBe(7777);
  expect(listen).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(1);
});
