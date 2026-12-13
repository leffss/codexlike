export function startStatefulHttp(): Promise<{
  url: string;
  calls: Record<string, unknown>[];
  close(): Promise<void>;
}>;
