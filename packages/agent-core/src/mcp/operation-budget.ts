import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

/** One logical operation, including all protocol continuations and human waits.
 * OAuth and elicitation share this budget; pausing never replenishes execution time.
 */
export class McpOperationBudget {
  readonly controller = new AbortController();
  private remainingMs: number;
  private startedAt = performance.now();
  private pauses = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly abort = () => this.controller.abort(this.parent?.reason);
  constructor(
    timeout: number,
    private readonly parent?: AbortSignal
  ) {
    this.remainingMs = timeout;
    parent?.addEventListener("abort", this.abort, { once: true });
    if (parent?.aborted) this.abort();
    this.arm();
  }
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  get remaining() {
    return Math.max(
      1,
      this.remainingMs - (this.pauses ? 0 : performance.now() - this.startedAt)
    );
  }
  private arm() {
    this.startedAt = performance.now();
    this.timer = setTimeout(
      () =>
        this.controller.abort(
          new McpError(ErrorCode.RequestTimeout, "MCP operation timed out")
        ),
      this.remainingMs
    );
  }
  pause(): () => void {
    if (this.pauses === 0) {
      this.remainingMs = this.remaining;
      clearTimeout(this.timer);
    }
    this.pauses++;
    let resumed = false;
    return () => {
      if (!resumed) {
        resumed = true;
        if (--this.pauses === 0 && !this.signal.aborted) this.arm();
      }
    };
  }
  dispose() {
    clearTimeout(this.timer);
    this.parent?.removeEventListener("abort", this.abort);
  }
}
