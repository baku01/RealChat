import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import serveStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import type { ErrorBody } from "@lume/contracts";
import { adminRoutes } from "./admin.ts";
import { authenticate, authRoutes } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Redis } from "./rate-limit.ts";

const ADMIN_DIST = fileURLToPath(new URL("../admin/dist/", import.meta.url));
const ADMIN_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export async function buildApp(config: Config, db: Db, redis: Redis): Promise<FastifyInstance> {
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
    methods: ["GET", "POST", "PATCH", "DELETE"],
    allowedHeaders: ["authorization", "content-type"],
    maxAge: 600,
  });
  app.addHook("onRequest", authenticate(db));

  app.get("/healthz", async () => {
    await Promise.all([db.query("select 1"), redis.ping()]);
    return { ok: true };
  });
  authRoutes(app, db, redis, config);
  adminRoutes(app, db);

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
