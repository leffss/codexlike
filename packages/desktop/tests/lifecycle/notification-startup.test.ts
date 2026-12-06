import { buildSync } from "esbuild";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isUnsupportedComActivation } from "../../src/lifecycle/notification-activation";

const filename = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
const bundled = buildSync({
  entryPoints: [filename],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["electron", "playwright-core", "node-pty"],
  loader: { ".ps1": "text" },
  define: { "import.meta.url": "'file:///entry.cjs'" },
}).outputFiles[0]!.text;

describe("Windows packaged COM startup rejection", () => {
  it.each(
    [
      [],
      ["--hidden"],
      ["--Embedding"],
      ["-Embedding=value"],
      ["prefix-Embedding"],
      ["/Embedding/path"],
    ].map((args) => ({ args }))
  )("ordinary argv $args does not match COM activation", ({ args }) => {
    expect(
      isUnsupportedComActivation("win32", true, ["CodexLike.exe", ...args])
    ).toBe(false);
  });
  it("does not reject development or other platforms", () => {
    expect(
      isUnsupportedComActivation("win32", false, ["electron", "-Embedding"])
    ).toBe(false);
    expect(
      isUnsupportedComActivation("darwin", true, ["app", "-Embedding"])
    ).toBe(false);
  });
  it.each(["-Embedding", "-eMbEdDiNg", "/Embedding"])(
    "%s exits before loading storage, locks or bootstrap",
    async (flag) => {
      const exits: number[] = [];
      runInNewContext(bundled, {
        exports: {},
        __filename: filename,
        __dirname: "unused",
        process: { platform: "win32", argv: ["CodexLike.exe", flag], env: {} },
        require(name: string) {
          if (name === "electron")
            return {
              app: {
                isPackaged: true,
                exit: (code: number) => exits.push(code),
              },
            };
          throw new Error(`Bootstrap dependency initialized: ${name}`);
        },
      });
      await Promise.resolve();
      expect(exits).toEqual([0]);
    }
  );
});
