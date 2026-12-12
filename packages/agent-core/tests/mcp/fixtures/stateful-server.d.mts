export function startStatefulHttp(): Promise<{
  url: string;
  close(): Promise<void>;
}>;
