import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import {
  AuditQuery,
  CreateKeyBody,
  CreateUserBody,
  IdParams,
  UpdateKeyBody,
  UpdateUserBody,
  type AccessKey,
  type AuditPage,
  type CreateKeyResult,
  type User,
} from "@lume/contracts";
import { audit } from "./audit.ts";
import { requireAdmin, toUser, USER_COLUMNS, type UserRow } from "./auth.ts";
import { hashPassword, hashToken, newAccessKey } from "./crypto.ts";
import { transaction, type Db } from "./db.ts";
import { AppError, isUniqueViolation } from "./errors.ts";
import type { Runners } from "./runners.ts";
import type { Runs } from "./runs.ts";

const ADMIN_LOCK = 7_103_552;
const AUDIT_PAGE = 50;

/** Serializa mudanças em administradores, para que duas simultâneas não removam os dois últimos. */
async function keepOneAdmin(client: PoolClient, change: () => Promise<void>): Promise<void> {
  await client.query("select pg_advisory_xact_lock($1)", [ADMIN_LOCK]);
  await change();
  const { rowCount } = await client.query("select 1 from users where role = 'admin' and active limit 1");
  if (!rowCount) throw new AppError("last_admin");
}

const emailConflict = (error: unknown): never => {
  throw isUniqueViolation(error) ? new AppError("email_in_use") : error;
};

interface KeyRow {
  id: string;
  label: string;
  prefix: string;
  user_id: string | null;
  user_email: string | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
}

const KEY_QUERY = `select k.id, k.label, k.prefix, k.user_id, u.email as user_email, k.expires_at, k.revoked_at,
  k.last_used_at, k.created_at from access_keys k left join users u on u.id = k.user_id`;

const toKey = (row: KeyRow): AccessKey => ({
  id: row.id,
  label: row.label,
  prefix: row.prefix,
  userId: row.user_id,
  userEmail: row.user_email,
  expiresAt: row.expires_at?.toISOString() ?? null,
  revokedAt: row.revoked_at?.toISOString() ?? null,
  lastUsedAt: row.last_used_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
});

export interface AdminDeps {
  runs: Runs;
  runners: Runners;
}

export function adminRoutes(app: FastifyInstance, db: Db, { runs, runners }: AdminDeps): void {
  app.get("/api/admin/users", async (request): Promise<User[]> => {
    requireAdmin(request);
    const { rows } = await db.query<UserRow>(`select ${USER_COLUMNS} from users u order by u.name, u.email`);
    return rows.map(toUser);
  });

  app.post("/api/admin/users", async (request, reply): Promise<User> => {
    const { user: actor } = requireAdmin(request);
    const body = CreateUserBody.parse(request.body);
    const passwordHash = await hashPassword(body.password);
    const created = await transaction(db, async (client) => {
      const { rows } = await client.query<UserRow>(
        `insert into users as u (email, name, role, password_hash) values ($1, $2, $3, $4) returning ${USER_COLUMNS}`,
        [body.email, body.name, body.role, passwordHash],
      );
      const user = toUser(rows[0]!);
      await audit(client, {
        action: "user.created",
        actor,
        target: user.id,
        detail: { email: user.email, role: user.role },
        ip: request.ip,
      });
      return user;
    }).catch(emailConflict);
    reply.code(201);
    return created;
  });

  app.patch("/api/admin/users/:id", async (request): Promise<User> => {
    const { user: actor } = requireAdmin(request);
    const { id } = IdParams.parse(request.params);
    const { password, ...fields } = UpdateUserBody.parse(request.body);
    // A própria senha muda pela rota de conta, que exige a atual.
    if (id === actor.id && (password || fields.active === false || fields.role === "user")) {
      throw new AppError("own_account");
    }
    const passwordHash = password ? await hashPassword(password) : null;
    const updated = await transaction(db, async (client) => {
      let user: User | undefined;
      await keepOneAdmin(client, async () => {
        const { rows } = await client.query<UserRow>(
          `update users u set email = coalesce($2, u.email), name = coalesce($3, u.name), role = coalesce($4, u.role),
             active = coalesce($5, u.active), password_hash = coalesce($6, u.password_hash),
             must_change_password = u.must_change_password or $6::text is not null,
             features = coalesce($7, u.features),
             cpus = case when $8 then $9 else u.cpus end, memory_mb = case when $10 then $11 else u.memory_mb end
           where u.id = $1 returning ${USER_COLUMNS}`,
          [
            id,
            fields.email ?? null,
            fields.name ?? null,
            fields.role ?? null,
            fields.active ?? null,
            passwordHash,
            fields.features ?? null,
            fields.cpus !== undefined,
            fields.cpus ?? null,
            fields.memoryMb !== undefined,
            fields.memoryMb ?? null,
          ],
        );
        if (!rows[0]) throw new AppError("not_found");
        user = toUser(rows[0]);
      });
      if (passwordHash || fields.active === false) {
        await client.query("delete from sessions where user_id = $1", [id]);
      }
      await audit(client, {
        action: "user.updated",
        actor,
        target: id,
        detail: { ...fields, ...(passwordHash ? { passwordReset: true } : {}) },
        ip: request.ip,
      });
      return user!;
    }).catch(emailConflict);
    if (fields.active === false) {
      // O acesso já acabou; se o broker estiver fora do ar, o container fica ocioso até ele voltar.
      void runs
        .stopUser(id)
        .then(() => runners.stop(id))
        .catch((error: unknown) => request.log.error({ err: error, userId: id }, "container não parado"));
    }
    return updated;
  });

  app.delete("/api/admin/users/:id", async (request, reply) => {
    const { user: actor } = requireAdmin(request);
    const { id } = IdParams.parse(request.params);
    if (id === actor.id) throw new AppError("own_account");
    const found = await db.query("update users set active = false where id = $1 returning 1", [id]);
    if (!found.rowCount) throw new AppError("not_found");
    // Os arquivos saem primeiro: se o broker falhar, a conta fica desativada e a exclusão pode ser repetida.
    await runs.stopUser(id);
    await runners.remove(id);
    await transaction(db, async (client) => {
      await keepOneAdmin(client, async () => {
        const { rows } = await client.query<{ email: string }>("delete from users where id = $1 returning email", [id]);
        if (!rows[0]) throw new AppError("not_found");
        await audit(client, {
          action: "user.deleted",
          actor,
          target: id,
          detail: { email: rows[0].email },
          ip: request.ip,
        });
      });
    });
    return reply.code(204).send();
  });

  app.get("/api/admin/keys", async (request): Promise<AccessKey[]> => {
    requireAdmin(request);
    const { rows } = await db.query<KeyRow>(`${KEY_QUERY} order by k.created_at desc`);
    return rows.map(toKey);
  });

  app.post("/api/admin/keys", async (request, reply): Promise<CreateKeyResult> => {
    const { user: actor } = requireAdmin(request);
    const body = CreateKeyBody.parse(request.body);
    const { secret, prefix } = newAccessKey();
    const key = await transaction(db, async (client) => {
      if (body.userId) {
        const owner = await client.query("select 1 from users where id = $1 for key share", [body.userId]);
        if (!owner.rowCount) throw new AppError("not_found");
      }
      const inserted = await client.query<{ id: string }>(
        `insert into access_keys (label, prefix, key_hash, user_id, expires_at) values ($1, $2, $3, $4, $5) returning id`,
        [body.label, prefix, hashToken(secret), body.userId, body.expiresAt],
      );
      const id = inserted.rows[0]!.id;
      await audit(client, {
        action: "key.created",
        actor,
        target: id,
        detail: { label: body.label, prefix, userId: body.userId, expiresAt: body.expiresAt },
        ip: request.ip,
      });
      const { rows } = await client.query<KeyRow>(`${KEY_QUERY} where k.id = $1`, [id]);
      return toKey(rows[0]!);
    });
    reply.code(201).header("cache-control", "no-store");
    return { key, secret };
  });

  app.patch("/api/admin/keys/:id", async (request): Promise<AccessKey> => {
    const { user: actor } = requireAdmin(request);
    const { id } = IdParams.parse(request.params);
    const { expiresAt } = UpdateKeyBody.parse(request.body);
    return transaction(db, async (client) => {
      const found = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from access_keys where id = $1 for update",
        [id],
      );
      if (!found.rows[0]) throw new AppError("not_found");
      if (found.rows[0].revoked_at) throw new AppError("key_revoked");
      await client.query("update access_keys set expires_at = $2 where id = $1", [id, expiresAt]);
      await audit(client, { action: "key.updated", actor, target: id, detail: { expiresAt }, ip: request.ip });
      const { rows } = await client.query<KeyRow>(`${KEY_QUERY} where k.id = $1`, [id]);
      return toKey(rows[0]!);
    });
  });

  app.post("/api/admin/keys/:id/revoke", async (request): Promise<AccessKey> => {
    const { user: actor } = requireAdmin(request);
    const { id } = IdParams.parse(request.params);
    return transaction(db, async (client) => {
      const revoked = await client.query(
        "update access_keys set revoked_at = now() where id = $1 and revoked_at is null",
        [id],
      );
      const { rows } = await client.query<KeyRow>(`${KEY_QUERY} where k.id = $1`, [id]);
      if (!rows[0]) throw new AppError("not_found");
      if (revoked.rowCount) {
        await client.query("delete from sessions where access_key_id = $1", [id]);
        await audit(client, {
          action: "key.revoked",
          actor,
          target: id,
          detail: { label: rows[0].label, prefix: rows[0].prefix },
          ip: request.ip,
        });
      }
      return toKey(rows[0]);
    });
  });

  app.get("/api/admin/audit", async (request): Promise<AuditPage> => {
    requireAdmin(request);
    const query = AuditQuery.parse(request.query);
    const { rows } = await db.query<{
      id: string;
      at: Date;
      actor_id: string | null;
      actor_email: string | null;
      action: string;
      target: string | null;
      detail: Record<string, unknown>;
      ip: string | null;
    }>(
      `select id::text, at, actor_id, actor_email, action, target, detail, host(ip) as ip from audit_log
        where ($1::bigint is null or id < $1) and ($2::text is null or action = $2)
        order by audit_log.id desc limit $3`,
      [query.before ?? null, query.action || null, AUDIT_PAGE + 1],
    );
    const page = rows.slice(0, AUDIT_PAGE);
    return {
      entries: page.map((row) => ({
        id: row.id,
        at: row.at.toISOString(),
        actorId: row.actor_id,
        actorEmail: row.actor_email,
        action: row.action,
        target: row.target,
        detail: row.detail,
        ip: row.ip,
      })),
      next: rows.length > AUDIT_PAGE ? page.at(-1)!.id : null,
    };
  });
}
