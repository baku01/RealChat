import { createPeer, type RpcHandlers, type RpcPeer } from "@lume/contracts/rpc";
import { exited, start, stop, type Command } from "./process.ts";
import { ProviderError } from "./provider.ts";

export { RpcError, type RpcHandlers } from "@lume/contracts/rpc";

export interface RpcClient extends Omit<RpcPeer, "fail"> {
  /** Só falha, quando o processo termina. */
  closed: Promise<never>;
  close(): void;
}

/** Inicia um processo que fala JSON-RPC pela entrada e saída padrão, como o `codex app-server`. */
export function startRpc(
  command: Command,
  args: string[],
  options: { env: Record<string, string>; cwd?: string },
  handlers: RpcHandlers,
): RpcClient {
  const child = start(command, args, options);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4_096);
  });
  const peer = createPeer(child.stdout, child.stdin, handlers);
  const closed = exited(child).then((code): never => {
    throw new ProviderError("failed", stderr.trim().split("\n").at(-1) || `processo encerrado (${code})`);
  });
  closed.catch((error) => peer.fail(error));
  return { request: peer.request, notify: peer.notify, closed, close: () => stop(child) };
}
