// Cliente mínimo da API do Docker Engine, só com o que o broker precisa.
import { request } from "node:http";

export class DockerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Volumes montados por subpasta exigem a API 1.45 (Docker 26). */
const API = "/v1.45";

export type Docker = <T = unknown>(method: string, path: string, body?: object) => Promise<T>;

export const createDocker =
  (socketPath: string): Docker =>
  (method, path, body) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const call = request(
        {
          socketPath,
          method,
          path: `${API}${path}`,
          timeout: 60_000,
          headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {},
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
          response.on("error", reject).on("end", () => {
            const status = response.statusCode ?? 0;
            let data: any = null;
            try {
              data = text ? JSON.parse(text) : null;
            } catch {
              // Um erro fora do padrão ainda traz o texto original na mensagem.
            }
            if (status < 400) resolve(data);
            else reject(new DockerError(status, data?.message ?? text));
          });
        },
      );
      call.on("error", reject).on("timeout", () => call.destroy(new Error("o Docker não respondeu a tempo")));
      call.end(payload);
    });
