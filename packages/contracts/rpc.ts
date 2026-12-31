// RPC em linhas de JSON, sem o campo `jsonrpc`: o formato do `codex app-server`, usado também entre a API e o runner.
import type { Readable, Writable } from "node:stream";

/** Erro devolvido pelo outro lado, diferente de a conexão ter caído. */
export class RpcError extends Error {}

export interface RpcHandlers {
  notification(method: string, params: any): void;
  /** `undefined` responde que o método não é aceito; uma exceção vira erro com a mensagem dela. */
  request(method: string, params: any): Promise<unknown>;
}

export interface RpcPeer {
  request(method: string, params?: unknown): Promise<any>;
  notify(method: string, params?: unknown): void;
  /** Encerra os pedidos pendentes e os próximos com este erro. */
  fail(error: Error): void;
}

interface Incoming {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string };
}

const MAX_LINE = 32 * 1024 * 1024;

/** O `readline` também corta em U+2028, que é válido dentro de um texto JSON; aqui só `\n` separa. */
function onLines(input: Readable, onLine: (line: string) => void): void {
  let parts: string[] = [];
  let size = 0;
  input.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = chunk.split("\n");
    const rest = lines.pop()!;
    for (const line of lines) {
      onLine([...parts, line].join(""));
      parts = [];
      size = 0;
    }
    if (!rest) return;
    parts.push(rest);
    size += rest.length;
    if (size > MAX_LINE) input.destroy(new Error("mensagem grande demais"));
  });
}

export function createPeer(input: Readable, output: Writable, handlers: RpcHandlers): RpcPeer {
  const pending = new Map<number | string, PromiseWithResolvers<unknown>>();
  let nextId = 0;
  let failure: Error | null = null;

  const send = (message: object) => {
    if (output.writable) output.write(`${JSON.stringify(message)}\n`);
  };

  async function answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      const result = await handlers.request(method, params);
      if (result === undefined) send({ id, error: { code: -32601, message: `não aceito: ${method}` } });
      else send({ id, result });
    } catch (error) {
      send({ id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  onLines(input, (line) => {
    let message: Incoming;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message !== "object" || message === null) return;
    if (message.method !== undefined) {
      if (message.id === undefined) handlers.notification(message.method, message.params);
      else void answer(message.id, message.method, message.params);
      return;
    }
    const call = message.id === undefined ? undefined : pending.get(message.id);
    if (!call) return;
    pending.delete(message.id!);
    if (message.error) call.reject(new RpcError(message.error.message ?? "erro"));
    else call.resolve(message.result);
  });

  return {
    async request(method, params) {
      if (failure) throw failure;
      const id = nextId++;
      const call = Promise.withResolvers<unknown>();
      pending.set(id, call);
      send({ id, method, params });
      return call.promise;
    },
    notify: (method, params) => send({ method, params }),
    fail(error) {
      failure ??= error;
      for (const call of pending.values()) call.reject(failure);
      pending.clear();
    },
  };
}
