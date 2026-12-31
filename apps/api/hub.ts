import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { SocketAuth, type ServerMessage } from "@lume/contracts";
import { findSession } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";

const AUTH_TIMEOUT_MS = 10_000;
/** Intervalo em que a sessão é conferida de novo e a conexão mostra que está viva. */
const CHECK_MS = 10_000;
/** Um app que não acompanha é desconectado; ao voltar, ele carrega o estado atual. */
const MAX_BUFFERED = 16 * 1024 * 1024;
const UNAUTHENTICATED = 4_401;

/** Conexões abertas dos apps, por usuário. */
export function createHub() {
  const sockets = new Map<string, Set<WebSocket>>();
  return {
    publish(userId: string, message: ServerMessage): void {
      const targets = sockets.get(userId);
      if (!targets) return;
      const data = JSON.stringify(message);
      for (const socket of targets) {
        if (socket.bufferedAmount > MAX_BUFFERED) socket.terminate();
        else socket.send(data);
      }
    },
    add(userId: string, socket: WebSocket): void {
      const set = sockets.get(userId) ?? new Set();
      sockets.set(userId, set.add(socket));
      socket.once("close", () => {
        set.delete(socket);
        if (set.size === 0 && sockets.get(userId) === set) sockets.delete(userId);
      });
    },
  };
}

export type Hub = ReturnType<typeof createHub>;

export function socketRoute(app: FastifyInstance, db: Db, hub: Hub, config: Config): void {
  app.get("/api/ws", { websocket: true }, (socket, request) => {
    socket.on("error", () => socket.terminate());
    const { origin } = request.headers;
    if (origin !== undefined && !config.allowedOrigins.includes(origin)) return socket.close(1008);

    const deadline = setTimeout(() => socket.close(UNAUTHENTICATED), AUTH_TIMEOUT_MS);
    let check: NodeJS.Timeout | undefined;
    socket.once("close", () => {
      clearTimeout(deadline);
      clearInterval(check);
    });

    // Depois do login, tudo o que o app pede vai por HTTP; daqui só saem avisos.
    socket.once("message", async (data) => {
      const refuse = () => socket.close(UNAUTHENTICATED);
      try {
        const { token } = SocketAuth.parse(JSON.parse(String(data)));
        const valid = async () => {
          const auth = await findSession(db, token, "app");
          return auth && !auth.user.mustChangePassword ? auth.user.id : null;
        };
        const userId = await valid();
        if (!userId) return refuse();
        clearTimeout(deadline);
        if (socket.readyState !== socket.OPEN) return;

        let alive = true;
        socket.on("pong", () => (alive = true));
        check = setInterval(() => {
          if (!alive) return socket.terminate();
          alive = false;
          socket.ping();
          // Uma falha momentânea do banco não derruba quem está conectado.
          valid().then((current) => current ?? refuse(), () => {});
        }, CHECK_MS);
        hub.add(userId, socket);
        socket.send(JSON.stringify({ type: "ready" } satisfies ServerMessage));
      } catch {
        refuse();
      }
    });
  });
}
