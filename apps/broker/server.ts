import { createServer, type IncomingMessage, type Server } from "node:http";
import { DockerError } from "./docker.ts";
import type { Containers, Limits } from "./containers.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class Refused extends Error {}

function limit(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !(value >= min && value <= max)) throw new Refused("limite inválido");
  return value;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) {
    text += chunk;
    if (text.length > 1_024) throw new Refused("corpo grande demais");
  }
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null) return body as Record<string, unknown>;
  } catch {
    // Cai na recusa abaixo.
  }
  throw new Refused("corpo inválido");
}

export function createBroker(containers: Containers): Server {
  /** Uma operação por vez em cada usuário, para que criar e remover não se cruzem. */
  const queues = new Map<string, Promise<unknown>>();
  function inOrder<T>(user: string, task: () => Promise<T>): Promise<T> {
    const result = (queues.get(user) ?? Promise.resolve()).then(task, task);
    const settled = result.catch(() => {}).then(() => {
      if (queues.get(user) === settled) queues.delete(user);
    });
    queues.set(user, settled);
    return result;
  }

  async function handle(request: IncomingMessage): Promise<unknown> {
    const route = `${request.method} ${request.url}`;
    if (route === "POST /stop-all") return containers.stopAll();
    const [, action, user] = /^POST \/(ensure|stop|remove)\/([0-9a-f-]{36})$/.exec(route) ?? [];
    if (!action || !user || !UUID.test(user)) throw new Refused("rota inválida");
    if (action === "stop") return inOrder(user, () => containers.stop(user));
    if (action === "remove") return inOrder(user, () => containers.remove(user));
    const body = await readBody(request);
    const limits: Limits = { cpus: limit(body.cpus, 0.1, 256), memoryMb: limit(body.memoryMb, 256, 1_048_576) };
    return inOrder(user, () => containers.ensure(user, limits, body.replace === true));
  }

  return createServer((request, response) => {
    handle(request).then(
      (result) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result ?? {})),
      (error: unknown) => {
        const refused = error instanceof Refused;
        if (!refused) console.error(`${request.method} ${request.url}:`, error instanceof DockerError ? error.message : error);
        response.writeHead(refused ? 400 : 502).end();
      },
    );
  });
}
