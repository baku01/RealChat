import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import serveStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import type { ErrorBody } from "@lume/contracts";
import { adminRoutes } from "./admin.ts";
import { authenticate, authRoutes } from "./auth.ts";
import { createBrokerClient, type Broker } from "./broker.ts";
import type { Config } from "./config.ts";
import { conversationRoutes } from "./conversations.ts";
import type { Db } from "./db.ts";
import { AppError } from "./errors.ts";
import { createHub, socketRoute } from "./hub.ts";
import { createProviders, providerRoutes } from "./providers.ts";
import type { Redis } from "./rate-limit.ts";
import { createRunners } from "./runners.ts";
import { createRuns } from "./runs.ts";

const ADMIN_DIST = fileURLToPath(new URL("../admin/dist/", import.meta.url));
const ADMIN_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export async function buildApp(
  config: Config,
  db: Db,
  redis: Redis,
  broker: Broker = createBrokerClient(config.brokerSocket),
): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: config.trustProxy || false,
    bodyLimit: 64 * 1024,
    logger: { level: config.logLevel, redact: ["req.headers.authorization", "req.headers.cookie"] },
  });

  app.decorateRequest("auth", null);

  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer");
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.status).send({ error: { code: error.code } } satisfies ErrorBody);
    }
    if (error instanceof ZodError) {
      const fields = [...new Set(error.issues.map((issue) => issue.path.join(".")).filter(Boolean))];
      return reply.code(400).send({ error: { code: "invalid_request", fields } } satisfies ErrorBody);
    }
    const status = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : 500;
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: "invalid_request" } } satisfies ErrorBody);
    }
    request.log.error({ err: error }, "erro não tratado");
    return reply.code(500).send({ error: { code: "internal" } } satisfies ErrorBody);
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: { code: "not_found" } } satisfies ErrorBody),
  );

  await app.register(cookie);
  await app.register(cors, {
    origin: config.allowedOrigins,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["authorization", "content-type"],
    maxAge: 600,
  });
  await app.register(websocket, { options: { maxPayload: 4_096 } });
  app.addHook("onRequest", authenticate(db));

  const hub = createHub();
  const runners = createRunners({
    broker,
    socketsDir: config.socketsDir,
    idleMs: config.idleMs,
    log: app.log,
    async limits(userId) {
      const { rows } = await db.query<{ cpus: number | null; memory_mb: number | null }>(
        "select cpus, memory_mb from users where id = $1 and active",
        [userId],
      );
      if (!rows[0]) throw new AppError("agent_unavailable");
      return { cpus: rows[0].cpus, memoryMb: rows[0].memory_mb };
    },
    async workspaces(userId) {
      const { rows } = await db.query<{ workspace_id: string }>(
        "select distinct workspace_id from conversations where user_id = $1",
        [userId],
      );
      return rows.map((row) => row.workspace_id);
    },
    onNotice(userId, notice) {
      if (notice.method !== "login_finished") return runs.onNotice(userId, notice);
      void providers.onLoginFinished(userId, notice.params.provider, notice.params.error);
    },
  });
  const providers = createProviders({ db, hub, runners, log: app.log });
  const runs = createRuns({
    db,
    hub,
    runners,
    log: app.log,
    onDisconnected: (userId, provider) => providers.saveAccount(userId, provider, { connected: false, label: null }),
  });
  await runs.recover();
  await runners.stopAll().catch((error: unknown) => app.log.error({ err: error }, "broker indisponível"));
  app.addHook("onClose", async () => {
    // Fechar as conexões encerra as respostas em andamento, que são gravadas antes de o banco fechar.
    await runners.close();
    await runs.drain();
  });

  app.get("/healthz", async () => {
    await Promise.all([db.query("select 1"), redis.ping()]);
    return { ok: true };
  });
  authRoutes(app, db, redis, config);
  adminRoutes(app, db, { runs, runners });
  providerRoutes(app, db, providers);
  conversationRoutes(app, { db, hub, runs, runners, providers });
  socketRoute(app, db, hub, config);

  // Em desenvolvimento o painel é servido pelo Vite, então a pasta pode não existir.
  if (existsSync(ADMIN_DIST)) {
    await app.register(serveStatic, {
      root: ADMIN_DIST,
      prefix: "/admin/",
      setHeaders: (reply) => {
        reply.header("content-security-policy", ADMIN_CSP);
      },
    });
    app.get("/", (_request, reply) => reply.redirect("/admin/"));
    app.get("/admin", (_request, reply) => reply.redirect("/admin/"));
  }
  return app;
}
