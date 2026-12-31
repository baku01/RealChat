import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, InjectOptions } from "fastify";
import pg from "pg";
import type { AccessKey, AuditPage, CreateKeyResult, LoginResult, User } from "@lume/contracts";
import { buildApp } from "../apps/api/app.ts";
import type { Broker } from "../apps/api/broker.ts";
import { loadConfig, type Config } from "../apps/api/config.ts";
import { connect, migrate, type Db } from "../apps/api/db.ts";
import { createRedis, type Redis } from "../apps/api/rate-limit.ts";

const ADMIN = { email: "admin@exemplo.com", password: "senha-do-admin-1" };
const PASSWORD = "senha-provisoria-1";
const NEXT_PASSWORD = "senha-definitiva-1";
const CLI = fileURLToPath(new URL("../apps/api/cli.ts", import.meta.url));

// A auditoria não aceita exclusão, então cada execução usa um banco novo em vez de limpar tabelas.
const removed: string[] = [];
/** Estes testes não usam containers; só conferem que os arquivos saem junto com o usuário. */
const broker: Broker = {
  ensure: async () => ({ started: false }),
  stop: async () => {},
  remove: async (userId) => void removed.push(userId),
  stopAll: async () => {},
};
const databaseName = `lume_test_${randomUUID().replaceAll("-", "")}`;
const maintenance = new pg.Client({ connectionString: process.env.DATABASE_URL });
let config: Config;
let db: Db;
let redis: Redis;
let app: FastifyInstance;
let admin: Record<string, string>;
let keySecret: string;

async function call<T>(options: InjectOptions, status: number): Promise<T> {
  const response = await app.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return (response.body ? response.json() : undefined) as T;
}

async function refused(options: InjectOptions, status: number, code: string): Promise<void> {
  const body = await call<{ error: { code: string } }>(options, status);
  assert.equal(body.error.code, code);
}

const asAdmin = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object): InjectOptions => ({
  method,
  url,
  headers: admin,
  ...(payload ? { payload } : {}),
});
const asUser = (token: string, url = "/api/auth/me"): InjectOptions => ({
  url,
  headers: { authorization: `Bearer ${token}` },
});
const login = (email: string, password: string, accessKey = keySecret): InjectOptions => ({
  method: "POST",
  url: "/api/auth/login",
  payload: { email, password, accessKey },
});

async function createUser(role: "admin" | "user" = "user"): Promise<User> {
  const email = `${randomUUID()}@exemplo.com`;
  return call(asAdmin("POST", "/api/admin/users", { email, name: "Pessoa", role, password: PASSWORD }), 201);
}
const createKey = (body: object = {}): Promise<CreateKeyResult> =>
  call(asAdmin("POST", "/api/admin/keys", { label: "teste", userId: null, expiresAt: null, ...body }), 201);

function runCli(args: string[], password: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, DATABASE_URL: config.databaseUrl, REDIS_URL: config.redisUrl },
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
    child.stdin.end(`${password}\n`);
  });
}

before(async () => {
  await maintenance.connect();
  await maintenance.query(`create database ${databaseName}`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${databaseName}`;
  config = {
    ...loadConfig({ ...process.env, DATABASE_URL: url.href, LUME_LOG_LEVEL: "error" }),
    redisPrefix: `${databaseName}:`,
  };
  db = connect(config.databaseUrl);
  redis = createRedis(config.redisUrl);
  await redis.connect();

  const args = ["create-admin", "--email", ADMIN.email, "--name", "Admin"];
  const created = await runCli(args, ADMIN.password);
  assert.equal(created.code, 0, created.output);
  assert.ok(!created.output.includes(ADMIN.password));
  assert.equal((await runCli(args, ADMIN.password)).code, 1, "e-mail repetido deveria falhar");

  app = await buildApp(config, db, redis, broker);
  const response = await app.inject({ method: "POST", url: "/api/auth/admin-login", payload: ADMIN });
  assert.equal(response.statusCode, 200, response.body);
  const cookie = response.cookies.find((item) => item.name === "lume_admin");
  assert.ok(cookie?.httpOnly && cookie.secure && cookie.sameSite === "Strict");
  admin = { cookie: `lume_admin=${cookie.value}`, "x-lume-client": "test" };
  keySecret = (await createKey({ label: "geral" })).secret;
});

beforeEach(async () => {
  for (const key of await redis.keys(`${config.redisPrefix}*`)) await redis.del(key);
});

after(async () => {
  await app?.close();
  await redis?.close();
  await db?.end();
  await maintenance.query(`drop database if exists ${databaseName} with (force)`);
  await maintenance.end();
});

test("a migração pode rodar de novo sem efeito", async () => {
  await Promise.all([migrate(db), migrate(db)]);
});

test("funcionário entra, troca a senha provisória e sai", async () => {
  const user = await createUser();
  const { token } = await call<LoginResult>(login(user.email.toUpperCase(), PASSWORD), 200);
  const me = await call<{ user: User }>(asUser(token), 200);
  assert.equal(me.user.mustChangePassword, true);

  const change = (current: string, next: string): InjectOptions => ({
    ...asUser(token, "/api/auth/password"),
    method: "POST",
    payload: { current, next },
  });
  await refused(change("errada", NEXT_PASSWORD), 400, "wrong_password");
  await refused(change(PASSWORD, PASSWORD), 400, "same_password");
  await refused(change(PASSWORD, "curta"), 400, "invalid_request");
  const changed = await call<{ user: User }>(change(PASSWORD, NEXT_PASSWORD), 200);
  assert.equal(changed.user.mustChangePassword, false);

  await refused(login(user.email, PASSWORD), 401, "invalid_credentials");
  await call(login(user.email, NEXT_PASSWORD), 200);

  await call({ ...asUser(token, "/api/auth/logout"), method: "POST" }, 204);
  await refused(asUser(token), 401, "unauthenticated");
});

test("credenciais erradas recebem sempre a mesma resposta e o motivo vai para a auditoria", async () => {
  const user = await createUser();
  await refused(login(user.email, "senha-errada-123"), 401, "invalid_credentials");
  await refused(login("ninguem@exemplo.com", PASSWORD), 401, "invalid_credentials");
  await refused(login(user.email, PASSWORD, "lume_inexistente"), 401, "invalid_credentials");
  const { entries } = await call<AuditPage>(asAdmin("GET", "/api/admin/audit?action=login.failed"), 200);
  assert.deepEqual(
    entries.slice(0, 3).map((entry) => entry.detail.reason),
    ["invalid_access_key", "unknown_user", "wrong_password"],
  );
});

test("muitas tentativas são bloqueadas, mesmo simultâneas", async () => {
  const user = await createUser();
  const attempts = await Promise.all(Array.from({ length: 14 }, () => app.inject(login(user.email, "errada"))));
  const count = (status: number) => attempts.filter((response) => response.statusCode === status).length;
  assert.deepEqual([count(401), count(429)], [10, 4]);
  await refused(login(user.email, PASSWORD), 429, "rate_limited");
});

test("a chave aparece uma vez, fica salva como hash e vale só para o dono", async () => {
  const [owner, other] = [await createUser(), await createUser()];
  const { key, secret } = await createKey({ userId: owner.id });
  const listed = await call<AccessKey[]>(asAdmin("GET", "/api/admin/keys"), 200);
  assert.ok(listed.some((item) => item.id === key.id && item.userEmail === owner.email));
  assert.ok(!JSON.stringify(listed).includes(secret));
  const { rows } = await db.query("select k::text as text from access_keys k where id = $1", [key.id]);
  assert.ok(!rows[0].text.includes(secret));

  await call(login(owner.email, PASSWORD, secret), 200);
  await refused(login(other.email, PASSWORD, secret), 401, "invalid_credentials");
});

test("revogar ou vencer a chave encerra as sessões dela", async () => {
  const user = await createUser();
  const revoked = await createKey();
  const first = await call<LoginResult>(login(user.email, PASSWORD, revoked.secret), 200);
  await call(asAdmin("POST", `/api/admin/keys/${revoked.key.id}/revoke`), 200);
  await refused(asUser(first.token), 401, "unauthenticated");
  await refused(login(user.email, PASSWORD, revoked.secret), 401, "invalid_credentials");
  const later = new Date(Date.now() + 60_000).toISOString();
  await refused(asAdmin("PATCH", `/api/admin/keys/${revoked.key.id}`, { expiresAt: later }), 409, "key_revoked");

  const expiring = await createKey({ expiresAt: later });
  const second = await call<LoginResult>(login(user.email, PASSWORD, expiring.secret), 200);
  await db.query("update access_keys set expires_at = now() - interval '1 second' where id = $1", [expiring.key.id]);
  await refused(asUser(second.token), 401, "unauthenticated");
  await refused(login(user.email, PASSWORD, expiring.secret), 401, "invalid_credentials");
});

test("desativar, redefinir a senha ou excluir encerra o acesso na hora", async () => {
  const user = await createUser();
  const url = `/api/admin/users/${user.id}`;
  const enter = async (password: string) => (await call<LoginResult>(login(user.email, password), 200)).token;

  let token = await enter(PASSWORD);
  await call(asAdmin("PATCH", url, { active: false }), 200);
  await refused(asUser(token), 401, "unauthenticated");
  await refused(login(user.email, PASSWORD), 401, "invalid_credentials");

  await call(asAdmin("PATCH", url, { active: true }), 200);
  token = await enter(PASSWORD);
  const reset = await call<User>(asAdmin("PATCH", url, { password: NEXT_PASSWORD }), 200);
  assert.equal(reset.mustChangePassword, true);
  await refused(asUser(token), 401, "unauthenticated");

  token = await enter(NEXT_PASSWORD);
  await call(asAdmin("DELETE", url), 204);
  await refused(asUser(token), 401, "unauthenticated");
});

test("a sessão do app não abre o painel e o painel exige o cabeçalho contra CSRF", async () => {
  const other = await createUser("admin");
  await db.query("update users set must_change_password = false where id = $1", [other.id]);
  const { token } = await call<LoginResult>(login(other.email, PASSWORD), 200);
  await refused(asUser(token, "/api/admin/users"), 403, "forbidden");
  await refused({ url: "/api/admin/users" }, 401, "unauthenticated");

  const forged = { ...asAdmin("DELETE", `/api/admin/users/${other.id}`), headers: { cookie: admin.cookie! } };
  await refused(forged, 403, "forbidden");

  const user = await createUser();
  const asPanel = { method: "POST", url: "/api/auth/admin-login", payload: { email: user.email, password: PASSWORD } } as const;
  await refused(asPanel, 401, "invalid_credentials");
});

test("senha provisória bloqueia o painel até a troca", async () => {
  const other = await createUser("admin");
  const payload = { email: other.email, password: PASSWORD };
  const response = await app.inject({ method: "POST", url: "/api/auth/admin-login", payload });
  const cookie = `lume_admin=${response.cookies[0]!.value}`;
  await refused({ url: "/api/admin/users", headers: { cookie } }, 403, "password_change_required");
});

test("o admin não remove a si mesmo e sempre sobra um administrador", async () => {
  const users = await call<User[]>(asAdmin("GET", "/api/admin/users"), 200);
  const self = `/api/admin/users/${users.find((user) => user.email === ADMIN.email)!.id}`;
  await refused(asAdmin("DELETE", self), 409, "own_account");
  await refused(asAdmin("PATCH", self, { role: "user" }), 409, "own_account");

  // Dois administradores tentando rebaixar um ao outro ao mesmo tempo: só um consegue.
  await db.query("update users set role = 'user' where email <> $1", [ADMIN.email]);
  const other = await createUser("admin");
  await db.query("update users set must_change_password = false where id = $1", [other.id]);
  const payload = { email: other.email, password: PASSWORD };
  const response = await app.inject({ method: "POST", url: "/api/auth/admin-login", payload });
  const headers = { cookie: `lume_admin=${response.cookies[0]!.value}`, "x-lume-client": "test" };
  const results = await Promise.all([
    app.inject(asAdmin("PATCH", `/api/admin/users/${other.id}`, { role: "user" })),
    app.inject({ method: "PATCH", url: self, headers, payload: { role: "user" } }),
  ]);
  const succeeded = results.filter((result) => result.statusCode === 200).length;
  const { rows } = await db.query("select count(*)::int as total from users where role = 'admin' and active");
  // Se o admin principal perdeu o papel, ele é restaurado para os próximos testes.
  await db.query("update users set role = 'admin' where email = $1", [ADMIN.email]);
  assert.equal(succeeded, 1);
  assert.equal(rows[0].total, 1);
});

test("e-mail repetido e dados inválidos são recusados", async () => {
  const user = await createUser();
  const body = { email: user.email, name: "Outra", role: "user", password: PASSWORD };
  await refused(asAdmin("POST", "/api/admin/users", body), 409, "email_in_use");
  const invalid = await call<{ error: { fields: string[] } }>(
    asAdmin("POST", "/api/admin/users", { ...body, email: "x", password: "curta" }),
    400,
  );
  assert.deepEqual(invalid.error.fields.toSorted(), ["email", "password"]);
  await refused(asAdmin("PATCH", `/api/admin/users/${randomUUID()}`, { name: "X" }), 404, "not_found");
});

test("a auditoria pagina, não guarda segredos e não aceita alteração", async () => {
  const { secret } = await createKey();
  for (let index = 0; index < 51; index++) await createKey();
  const first = await call<AuditPage>(asAdmin("GET", "/api/admin/audit"), 200);
  assert.equal(first.entries.length, 50);
  const second = await call<AuditPage>(asAdmin("GET", `/api/admin/audit?before=${first.next}`), 200);
  assert.ok(BigInt(second.entries[0]!.id) < BigInt(first.entries.at(-1)!.id));

  const { rows } = await db.query("select string_agg(a::text, ' ') as text from audit_log a");
  for (const value of [secret, PASSWORD, NEXT_PASSWORD, ADMIN.password]) assert.ok(!rows[0].text.includes(value));
  for (const sql of ["update audit_log set action = 'x'", "delete from audit_log", "truncate audit_log"]) {
    await assert.rejects(db.query(sql), /apenas insercao/);
  }
});

test("CORS aceita só as origens do aplicativo", async () => {
  const preflight = (origin: string) =>
    app.inject({
      method: "OPTIONS",
      url: "/api/auth/login",
      headers: { origin, "access-control-request-method": "POST" },
    });
  assert.equal(
    (await preflight("tauri://localhost")).headers["access-control-allow-origin"],
    "tauri://localhost",
  );
  assert.equal((await preflight("https://site-qualquer.com")).headers["access-control-allow-origin"], undefined);
});
