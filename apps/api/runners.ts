import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { RunnerNotice, type RunnerCommands, type RunnerMethods } from "@lume/contracts";
import { createPeer, type RpcPeer } from "@lume/contracts/rpc";
import type { Broker, ContainerLimits } from "./broker.ts";
import { AppError } from "./errors.ts";

const CONNECT_TIMEOUT_MS = 60_000;

export interface Runner {
  request<M extends keyof RunnerMethods>(method: M, params: RunnerMethods[M]["params"]): Promise<unknown>;
  notify<C extends keyof RunnerCommands>(command: C, params: RunnerCommands[C]): void;
}

interface Connection extends Runner {
  socket: Socket;
}

interface Entry {
  server: Server;
  connection: Connection | null;
  /** Resolvido quando o runner conecta e termina a limpeza inicial. */
  connected: PromiseWithResolvers<Connection>;
  /** Execuções e logins em andamento; o container só para quando chega a zero. */
  users: number;
  idle: NodeJS.Timeout | undefined;
  /** Ligar e desligar o container acontecem um de cada vez. */
  queue: Promise<unknown>;
}

export interface RunnersOptions {
  broker: Broker;
  socketsDir: string;
  idleMs: number;
  limits(userId: string): Promise<ContainerLimits>;
  /** Pastas de trabalho das conversas que ainda existem. */
  workspaces(userId: string): Promise<string[]>;
  onNotice(userId: string, notice: RunnerNotice): void;
  log: { warn(detail: object, message: string): void };
}

/** Conexões com os containers. O caminho do socket identifica o usuário, então nenhum se passa por outro. */
export function createRunners(options: RunnersOptions) {
  const { broker, log } = options;
  const entries = new Map<string, Promise<Entry>>();

  function accept(userId: string, entry: Entry, socket: Socket): void {
    // Só o primeiro vale: um comando do agente não toma o lugar do runner enquanto ele está no ar.
    if (entry.connection) return void socket.destroy();
    const peer: RpcPeer = createPeer(socket, socket, {
      notification(method, params) {
        const notice = RunnerNotice.safeParse({ method, params });
        if (notice.success) options.onNotice(userId, notice.data);
        else log.warn({ userId, method }, "aviso inválido do runner");
      },
      request: async () => undefined,
    });
    const connection: Connection = {
      socket,
      request: (method, params) => peer.request(method, params),
      notify: (command, params) => peer.notify(command, params),
    };
    entry.connection = connection;
    socket.on("error", () => {});
    socket.once("close", () => {
      peer.fail(new AppError("agent_unavailable"));
      if (entry.connection !== connection) return;
      entry.connection = null;
      entry.connected = Promise.withResolvers();
    });
    options
      .workspaces(userId)
      .then((keep) => connection.request("prune", { keep }))
      .catch((error: unknown) => log.warn({ userId, err: error }, "limpeza inicial do container falhou"))
      .then(() => {
        if (entry.connection === connection) entry.connected.resolve(connection);
      });
  }

  async function open(userId: string): Promise<Entry> {
    const directory = join(options.socketsDir, userId);
    const path = join(directory, "ctl.sock");
    await mkdir(directory, { recursive: true });
    await rm(path, { force: true });
    const server = createServer((socket) => accept(userId, entry, socket));
    const entry: Entry = {
      server,
      connection: null,
      connected: Promise.withResolvers(),
      users: 0,
      idle: undefined,
      queue: Promise.resolve(),
    };
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(path, resolve);
    });
    // O usuário do container é outro; a pasta é que limita quem chega até aqui.
    await chmod(path, 0o666);
    return entry;
  }

  function entryOf(userId: string): Promise<Entry> {
    let entry = entries.get(userId);
    if (!entry) {
      entry = open(userId);
      entries.set(userId, entry);
      entry.catch(() => entries.delete(userId));
    }
    return entry;
  }

  function inOrder<T>(entry: Entry, task: () => Promise<T>): Promise<T> {
    const result = entry.queue.then(task, task);
    entry.queue = result.catch(() => {});
    return result;
  }

  async function connect(userId: string, entry: Entry): Promise<Connection> {
    const before = entry.connection;
    const { started } = await broker.ensure(userId, await options.limits(userId), entry.users <= 1);
    // O container acabou de subir, então a conexão antiga é de um que já não existe.
    if (started && before && entry.connection === before) {
      const closed = new Promise((resolve) => before.socket.once("close", resolve));
      before.socket.destroy();
      await closed;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new AppError("agent_unavailable")), CONNECT_TIMEOUT_MS);
    });
    return Promise.race([entry.connected.promise, timeout]).finally(() => clearTimeout(timer));
  }

  async function shutdown(userId: string, entry: Entry): Promise<void> {
    clearTimeout(entry.idle);
    entries.delete(userId);
    entry.connection?.socket.destroy();
    await new Promise((resolve) => entry.server.close(resolve));
  }

  return {
    /** Liga o container se preciso. Quem chama devolve com `release` ao terminar. */
    async acquire(userId: string): Promise<{ runner: Runner; release: () => void }> {
      const entry = await entryOf(userId);
      clearTimeout(entry.idle);
      entry.users++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (--entry.users > 0) return;
        clearTimeout(entry.idle);
        entry.idle = setTimeout(() => {
          void inOrder(entry, async () => {
            if (entry.users === 0 && (await entries.get(userId)) === entry) await broker.stop(userId);
          }).catch((error: unknown) => log.warn({ userId, err: error }, "não foi possível parar o container"));
        }, options.idleMs);
        entry.idle.unref();
      };
      try {
        return { runner: await inOrder(entry, () => connect(userId, entry)), release };
      } catch (error) {
        release();
        throw error;
      }
    },

    /** Conexão atual, sem ligar o container. */
    async current(userId: string): Promise<Runner | null> {
      return (await entries.get(userId))?.connection ?? null;
    },

    async stop(userId: string): Promise<void> {
      const entry = await entries.get(userId);
      if (entry) await shutdown(userId, entry);
      await broker.stop(userId);
    },

    /** Apaga o container e os arquivos do usuário. */
    async remove(userId: string): Promise<void> {
      await broker.remove(userId);
      const entry = await entries.get(userId);
      if (entry) await shutdown(userId, entry);
      await rm(join(options.socketsDir, userId), { recursive: true, force: true });
    },

    /** Os containers que sobraram de antes de a API reiniciar não têm mais ninguém esperando por eles. */
    stopAll: () => broker.stopAll(),

    async close(): Promise<void> {
      await Promise.all([...entries].map(async ([userId, entry]) => shutdown(userId, await entry)));
    },
  };
}

export type Runners = ReturnType<typeof createRunners>;
