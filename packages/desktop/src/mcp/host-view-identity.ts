// Only call on host-authored view shapes after redaction. Peer metadata, schemas,
// URIs, cursors and credentials are deliberately outside this allowlist.
export function restoreHostViewIdentity(
  original: unknown,
  target: unknown
): void {
  if (
    !original ||
    !target ||
    typeof original !== "object" ||
    typeof target !== "object"
  )
    return;
  const source = original as Record<string, unknown>,
    result = target as Record<string, unknown>;
  for (const key of ["workspacePath", "digest"])
    if (key in source) result[key] = source[key];
  if (source.config && result.config) {
    const config = source.config as Record<string, unknown>,
      display = result.config as Record<string, unknown>;
    for (const key of ["id", "name", "cwd"])
      if (key in config) display[key] = config[key];
  }
  for (const key of ["servers", "tools"]) {
    if (Array.isArray(source[key]) && Array.isArray(result[key])) {
      (source[key] as Record<string, unknown>[]).forEach((item, index) => {
        const displayed = (result[key] as Record<string, unknown>[])[index]!;
        for (const field of key === "servers"
          ? ["id", "name"]
          : ["serverId", "serverName", "originalName", "name"])
          if (field in item) displayed[field] = item[field];
        restoreHostViewIdentity(item, displayed);
      });
    }
  }
  if (source.workspace)
    restoreHostViewIdentity(source.workspace, result.workspace);
}
