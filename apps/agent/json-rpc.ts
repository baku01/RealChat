import { createInterface } from "node:readline";
import { exited, start, stop, type Command } from "./process.ts";
import { ProviderError } from "./provider.ts";

/** Erro devolvido pelo servidor, diferente de o processo ter caído. */
export class RpcError extends Error {}

interface Incoming {
  id?: number | string;
  method?: string;
  params?: any;
  result?: unknown;
  error?: { message?: string };
}

export interface RpcHandlers {
  notification(method: string, params: any): void;
  /** Pedidos feitos pelo servidor. `undefined` responde que o método não é aceito. */
  request(method: string, params: any): Promise<unknown>;
}

export interface RpcClient {
  request(method: string, params?: unknown): Promise<any>;
  notify(method: string, params?: unknown): void;
  /** Só falha, quando o processo termina. */
  closed: Promise<never>;
  close(): void;
}

/** JSON-RPC em linhas de JSON por stdio, sem o campo `jsonrpc`, como o `codex app-server` usa. */
export function startRpc(
  command: Command,
  args: string[],
  options: { env: Record<string, string>; cwd?: string },
  handlers: RpcHandlers,
): RpcClient {
  const child = start(command, args, options);
  const pending = new Map<number | string, PromiseWithResolvers<unknown>>();
  let nextId = 0;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4_096);
  });

  const closed = exited(child).then((code): never => {
    throw new ProviderError("failed", stderr.trim().split("\n").at(-1) || `processo encerrado (${code})`);
  });
  closed.catch((error) => {
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  });

  const send = (message: object) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const answer = async (id: number | string, method: string, params: unknown) => {
    const result = await handlers.request(method, params).catch(() => undefined);
    send(result === undefined ? { id, error: { code: -32601, message: `não aceito: ${method}` } } : { id, result });
  };

  createInterface({ input: child.stdout }).on("line", (line) => {
    let message: Incoming;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method !== undefined) {
      if (message.id === undefined) handlers.notification(message.method, message.params);
      else void answer(message.id, message.method, message.params);
      return;
    }
    const call = message.id === undefined ? undefined : pending.get(message.id);
    if (!call) return;
    pending.delete(message.id!);
    if (message.error) call.reject(new RpcError(message.error.message ?? "erro do provider"));
    else call.resolve(message.result);
  });

  return {
    request(method, params) {
      const id = nextId++;
      const call = Promise.withResolvers<unknown>();
      pending.set(id, call);
      send({ id, method, params });
      return Promise.race([call.promise, closed]);
    },
    notify: (method, params) => send({ method, params }),
    closed,
    close: () => stop(child),
  };
}
