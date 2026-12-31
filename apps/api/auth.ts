import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AdminLoginBody,
  ChangePasswordBody,
  LoginBody,
  type LoginResult,
  type MeResult,
  type User,
} from "@lume/contracts";
import { audit } from "./audit.ts";
import type { Config } from "./config.ts";
import { hashPassword, hashToken, newSessionToken, verifyPassword, wastePasswordCheck } from "./crypto.ts";
import { transaction, type Db, type Queryable } from "./db.ts";
import { AppError } from "./errors.ts";
import { loginLimiter, type Redis } from "./rate-limit.ts";

export const ADMIN_COOKIE = "lume_admin";
/** Um site externo não consegue enviar este cabeçalho sem passar pelo CORS, o que barra CSRF. */
export const CSRF_HEADER = "x-lume-client";
const APP_SESSION_DAYS = 30;
const ADMIN_SESSION_HOURS = 12;

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: User["role"];
  active: boolean;
  must_change_password: boolean;
  features: User["features"];
  cpus: number | null;
  memory_mb: number | null;
  created_at: Date;
  last_login_at: Date | null;
}

export const USER_COLUMNS =
  "u.id, u.email, u.name, u.role, u.active, u.must_change_password, u.features, u.cpus, u.memory_mb, u.created_at, u.last_login_at";

export const toUser = (row: UserRow): User => ({
  id: row.id,
  email: row.email,
  name: row.name,
  role: row.role,
  active: row.active,
  mustChangePassword: row.must_change_password,
  features: row.features,
  cpus: row.cpus,
  memoryMb: row.memory_mb,
  createdAt: row.created_at.toISOString(),
  lastLoginAt: row.last_login_at?.toISOString() ?? null,
});

export interface Auth {
  user: User;
  sessionId: string;
  kind: "app" | "admin";
}

declare module "fastify" {
  interface FastifyRequest {
    auth: Auth | null;
  }
}

/** Uma chave vale se não foi revogada, não venceu e não pertence a outro usuário. */
const KEY_IS_VALID =
  "k.revoked_at is null and (k.expires_at is null or k.expires_at > now()) and (k.user_id is null or k.user_id = u.id)";

export async function findSession(db: Db, token: string, kind: Auth["kind"]): Promise<Auth | null> {
  // Tudo é conferido a cada requisição, então revogar ou desativar tem efeito imediato.
  const { rows } = await db.query<UserRow & { session_id: string }>(
    `select s.id as session_id, ${USER_COLUMNS}
       from sessions s
       join users u on u.id = s.user_id
       left join access_keys k on k.id = s.access_key_id
      where s.token_hash = $1 and s.kind = $2 and s.expires_at > now() and u.active
        and case s.kind when 'admin' then u.role = 'admin' else k.id is not null and ${KEY_IS_VALID} end`,
    [hashToken(token), kind],
  );
  const row = rows[0];
  return row ? { user: toUser(row), sessionId: row.session_id, kind } : null;
}

export function authenticate(db: Db) {
  return async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      request.auth = await findSession(db, header.slice(7), "app");
      return;
    }
    const cookie = request.cookies[ADMIN_COOKIE];
    if (!cookie) return;
    const safe = request.method === "GET" || request.method === "HEAD";
    if (!safe && request.headers[CSRF_HEADER] === undefined) throw new AppError("forbidden");
    request.auth = await findSession(db, cookie, "admin");
  };
}

/** Exige sessão; com senha provisória, só libera as rotas de conta. */
export function currentAuth(request: FastifyRequest, options: { allowPasswordChange?: boolean } = {}): Auth {
  if (!request.auth) throw new AppError("unauthenticated");
  if (request.auth.user.mustChangePassword && !options.allowPasswordChange) {
    throw new AppError("password_change_required");
  }
  return request.auth;
}

export function requireAdmin(request: FastifyRequest): Auth {
  const auth = currentAuth(request);
  if (auth.kind !== "admin") throw new AppError("forbidden");
  return auth;
}

async function createSession(
  db: Queryable,
  userId: string,
  kind: Auth["kind"],
  accessKeyId: string | null,
): Promise<{ token: string; expiresAt: Date }> {
  const token = newSessionToken();
  const hours = kind === "admin" ? ADMIN_SESSION_HOURS : APP_SESSION_DAYS * 24;
  const { rows } = await db.query<{ expires_at: Date }>(
    `insert into sessions (token_hash, user_id, kind, access_key_id, expires_at)
     values ($1, $2, $3, $4, now() + make_interval(hours => $5)) returning expires_at`,
    [hashToken(token), userId, kind, accessKeyId, hours],
  );
  await db.query("delete from sessions where expires_at < now()");
  return { token, expiresAt: rows[0]!.expires_at };
}

export function authRoutes(app: FastifyInstance, db: Db, redis: Redis, config: Config): void {
  const limiter = loginLimiter(redis, config.redisPrefix);

  async function login(
    request: FastifyRequest,
    kind: Auth["kind"],
    body: { email: string; password: string; accessKey?: string },
  ) {
    await limiter.attempt(request.ip, body.email);
    const { rows } = await db.query<UserRow & { password_hash: string }>(
      `select ${USER_COLUMNS}, u.password_hash from users u where u.email = $1`,
      [body.email],
    );
    const row = rows[0];
    const passwordMatches = row
      ? await verifyPassword(body.password, row.password_hash)
      : await wastePasswordCheck(body.password).then(() => false);

    // A resposta é a mesma em qualquer falha; o motivo fica só na auditoria.
    const refuse = async (reason: string): Promise<never> => {
      await audit(db, {
        action: "login.failed",
        actorEmail: body.email,
        detail: { kind, reason },
        ip: request.ip,
      });
      throw new AppError("invalid_credentials");
    };

    if (!row) return refuse("unknown_user");
    if (!passwordMatches) return refuse("wrong_password");
    if (!row.active) return refuse("inactive_user");
    if (kind === "admin" && row.role !== "admin") return refuse("not_admin");

    let accessKeyId: string | null = null;
    if (kind === "app") {
      const keys = await db.query<{ id: string }>(
        `update access_keys k set last_used_at = now() from users u
          where u.id = $1 and k.key_hash = $2 and ${KEY_IS_VALID} returning k.id`,
        [row.id, hashToken(body.accessKey ?? "")],
      );
      accessKeyId = keys.rows[0]?.id ?? null;
      if (!accessKeyId) return refuse("invalid_access_key");
    }

    const session = await transaction(db, async (client) => {
      await client.query("update users set last_login_at = now() where id = $1", [row.id]);
      await audit(client, { action: "login.succeeded", actor: row, detail: { kind }, ip: request.ip });
      return createSession(client, row.id, kind, accessKeyId);
    });
    await limiter.succeeded(request.ip, body.email);
    return { ...session, user: toUser({ ...row, last_login_at: new Date() }) };
  }

  const cookieOptions = {
    path: "/",
    httpOnly: true,
    sameSite: "strict",
    secure: config.cookieSecure,
  } as const;

  app.post("/api/auth/login", async (request): Promise<LoginResult> => {
    const { token, user } = await login(request, "app", LoginBody.parse(request.body));
    return { token, user };
  });

  app.post("/api/auth/admin-login", async (request, reply: FastifyReply): Promise<MeResult> => {
    const { token, user, expiresAt } = await login(request, "admin", AdminLoginBody.parse(request.body));
    reply.setCookie(ADMIN_COOKIE, token, { ...cookieOptions, expires: expiresAt });
    return { user };
  });

  app.get("/api/auth/me", async (request): Promise<MeResult> => {
    return { user: currentAuth(request, { allowPasswordChange: true }).user };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const auth = currentAuth(request, { allowPasswordChange: true });
    await transaction(db, async (client) => {
      await client.query("delete from sessions where id = $1", [auth.sessionId]);
      await audit(client, { action: "logout", actor: auth.user, detail: { kind: auth.kind }, ip: request.ip });
    });
    if (auth.kind === "admin") reply.clearCookie(ADMIN_COOKIE, cookieOptions);
    return reply.code(204).send();
  });

  app.post("/api/auth/password", async (request): Promise<MeResult> => {
    const auth = currentAuth(request, { allowPasswordChange: true });
    const body = ChangePasswordBody.parse(request.body);
    await limiter.attempt(request.ip, auth.user.email);
    const { rows } = await db.query<{ password_hash: string }>("select password_hash from users where id = $1", [
      auth.user.id,
    ]);
    if (!rows[0] || !(await verifyPassword(body.current, rows[0].password_hash))) throw new AppError("wrong_password");
    if (body.current === body.next) throw new AppError("same_password");
    const passwordHash = await hashPassword(body.next);
    await transaction(db, async (client) => {
      await client.query("update users set password_hash = $1, must_change_password = false where id = $2", [
        passwordHash,
        auth.user.id,
      ]);
      await client.query("delete from sessions where user_id = $1 and id <> $2", [auth.user.id, auth.sessionId]);
      await audit(client, { action: "password.changed", actor: auth.user, ip: request.ip });
    });
    await limiter.succeeded(request.ip, auth.user.email);
    return { user: { ...auth.user, mustChangePassword: false } };
  });
}
