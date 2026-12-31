import { request } from "node:http";
import { AppError } from "./errors.ts";

export interface ContainerLimits {
  cpus: number | null;
  memoryMb: number | null;
}

/** Quem mexe nos containers. A API nunca fala com o Docker. */
export interface Broker {
  /** Com `replace`, um container criado por uma versão antiga da imagem é trocado. */
  ensure(userId: string, limits: ContainerLimits, replace: boolean): Promise<{ started: boolean }>;
  stop(userId: string): Promise<void>;
  /** Apaga também os arquivos do usuário. */
  remove(userId: string): Promise<void>;
  stopAll(): Promise<void>;
}

export function createBrokerClient(socketPath: string): Broker {
  const call = (path: string, body?: object): Promise<any> =>
    new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : "";
      const outgoing = request(
        { socketPath, method: "POST", path, timeout: 120_000, headers: { "content-length": Buffer.byteLength(payload) } },
        (response) => {
          let text = "";
          response.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
          response.on("error", reject).on("end", () => {
            if (response.statusCode === 200) resolve(JSON.parse(text));
            else reject(new AppError("agent_unavailable"));
          });
        },
      );
      outgoing
        .on("error", () => reject(new AppError("agent_unavailable")))
        .on("timeout", () => outgoing.destroy())
        .end(payload);
    });
  return {
    ensure: (userId, limits, replace) => call(`/ensure/${userId}`, { ...limits, replace }),
    stop: (userId) => call(`/stop/${userId}`),
    remove: (userId) => call(`/remove/${userId}`),
    stopAll: () => call("/stop-all"),
  };
}
