import type { Server } from "node:http";
export function listenSafePort(server: Server): Promise<number>;
