/** COM's generic embedding switch is exact, not an application launch intent. */
export function isUnsupportedComActivation(
  platform: string,
  packaged: boolean,
  argv: string[]
): boolean {
  return (
    platform === "win32" &&
    packaged &&
    argv.slice(1).some((arg) => /^[-/]embedding$/i.test(arg))
  );
}
