// Infraestrutura dos testes: banco próprio por arquivo e containers trocados por processos com CLIs falsos.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, InjectOptions } from "fastify";
import pg from "pg";
import type { ConversationDetail, CreateKeyResult, LoginResult, Message, ServerMessage, User } from "@lume/contracts";
import { buildApp } from "../apps/api/app.ts";
import type { Broker } from "../apps/api/broker.ts";
import { loadConfig, type Config } from "../apps/api/config.ts";
import { hashPassword } from "../apps/api/crypto.ts";
import { connect, migrate, type Db } from "../apps/api/db.ts";
import { createRedis } from "../apps/api/rate-limit.ts";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export async function until<T>(read: () => T | Promise<T>, what: string, ms = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  while (true) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) assert.fail(`não aconteceu a tempo: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Mesmo runner do container, sem o Docker: a isolação de verdade é testada em tests/docker. */
export function processBroker(root: string): Broker & { home(userId: string): string; process(userId: string): ChildProcess | undefined } {
  const children = new Map<string, ChildProcess>();
  const home = (userId: string) => join(root, "homes", userId);
  const running = (child: ChildProcess | undefined) => child && child.exitCode === null && child.signalCode === null;

  async function stop(userId: string): Promise<void> {
    const child = children.get(userId);
    children.delete(userId);
    if (!child || !running(child)) return;
    const gone = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await gone;
  }
  return {
    home,
    process: (userId) => children.get(userId),
    async ensure(userId) {
      if (running(children.get(userId))) return { started: false };
      await mkdir(home(userId), { recursive: true });
      const child = spawn(process.execPath, [path("../apps/agent/runner.ts")], {
        stdio: ["ignore", "inherit", "inherit"],
        env: {
          PATH: process.env.PATH,
          HOME: home(userId),
          LUME_CTL: join(root, "sockets", userId, "ctl.sock"),
          LUME_CLAUDE_BIN: path("./fakes/claude.mjs"),
          LUME_CODEX_BIN: path("./fakes/codex.mjs"),
        },
      });
      children.set(userId, child);
      return { started: true };
    },
    stop,
    async remove(userId) {
      await stop(userId);
      await rm(home(userId), { recursive: true, force: true });
    },
    async stopAll() {
      await Promise.all([...children.keys()].map(stop));
    },
  };
}

export const ADMIN = { email: "admin@exemplo.com", password: "senha-do-admin-1" };
export const PASSWORD = "senha-provisoria-1";
const NEXT_PASSWORD = "senha-definitiva-1";

export interface Person {
  user: User;
  token: string;
  call<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: object, status?: number): Promise<T>;
  refused(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body: object | undefined, status: number, code: string): Promise<void>;
}

export async function startStack(env: NodeJS.ProcessEnv = {}) {
  const name = `lume_test_${randomUUID().replaceAll("-", "")}`;
  const maintenance = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await maintenance.connect();
  await maintenance.query(`create database ${name}`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  const root = await mkdtemp(join(tmpdir(), "lume-"));
  const config: Config = {
    ...loadConfig({
      ...process.env,
      DATABASE_URL: url.href,
      LUME_LOG_LEVEL: "error",
      LUME_SOCKETS_DIR: join(root, "sockets"),
      ...env,
    }),
    redisPrefix: `${name}:`,
  };
  const db: Db = connect(config.databaseUrl);
  await migrate(db);
  const redis = createRedis(config.redisUrl);
  await redis.connect();
  const broker = processBroker(root);

  await db.query(
    "insert into users (email, name, role, password_hash, must_change_password) values ($1, 'Admin', 'admin', $2, false)",
    [ADMIN.email, await hashPassword(ADMIN.password)],
  );

  const stack = {
    db,
    broker,
    config,
    app: await buildApp(config, db, redis, broker),
    admin: {} as Record<string, string>,
    key: "",
    url: "",

    async inject<T>(request: InjectOptions, status: number): Promise<T> {
      const response = await stack.app.inject(request);
      assert.equal(response.statusCode, status, `${request.method} ${String(request.url)}: ${response.body}`);
      return (response.body ? response.json() : undefined) as T;
    },
    asAdmin<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", target: string, payload?: object, status = 200) {
      return stack.inject<T>({ method, url: target, headers: stack.admin, ...(payload ? { payload } : {}) }, status);
    },

    /** Funcionário com a senha já trocada e a sessão do app aberta. */
    async person(label = "Pessoa"): Promise<Person> {
      const email = `${randomUUID()}@exemplo.com`;
      const body = { email, name: label, role: "user", password: PASSWORD };
      await stack.asAdmin<User>("POST", "/api/admin/users", body, 201);
      const { token } = await stack.inject<LoginResult>(
        { method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD, accessKey: stack.key } },
        200,
      );
      const headers = { authorization: `Bearer ${token}` };
      const call: Person["call"] = (method, target, payload, status = method === "GET" ? 200 : undefined) =>
        stack.app
          .inject({ method, url: target, headers, ...(payload ? { payload } : {}) })
          .then((response) => {
            if (status === undefined) assert.ok(response.statusCode < 300, `${method} ${target}: ${response.body}`);
            else assert.equal(response.statusCode, status, `${method} ${target}: ${response.body}`);
            return (response.body ? response.json() : undefined) as never;
          });
      const { user } = await call<{ user: User }>("POST", "/api/auth/password", { current: PASSWORD, next: NEXT_PASSWORD });
      return {
        user,
        token,
        call,
        async refused(method, target, payload, status, code) {
          const { error } = await call<{ error: { code: string } }>(method, target, payload, status);
          assert.equal(error.code, code);
        },
      };
    },
    credentials: (person: Person) => ({ email: person.user.email, password: NEXT_PASSWORD }),

    /** Conexão de tempo real, como a do app. */
    async listen(person: Person) {
      const socket = new WebSocket(`${stack.url.replace("http", "ws")}/api/ws`);
      const received: ServerMessage[] = [];
      let closed: number | null = null;
      socket.onopen = () => socket.send(JSON.stringify({ type: "auth", token: person.token }));
      socket.onmessage = ({ data }) => void received.push(JSON.parse(String(data)));
      socket.onclose = ({ code }) => void (closed = code);
      await until(() => received.some((message) => message.type === "ready"), "WebSocket pronto");
      return {
        received,
        closed: () => closed,
        close: () => socket.close(),
        wait: <T extends ServerMessage["type"]>(
          type: T,
          matches: (message: Extract<ServerMessage, { type: T }>) => boolean = () => true,
        ) =>
          until(
            () =>
              received.find((message): message is Extract<ServerMessage, { type: T }> =>
                message.type === type && matches(message as Extract<ServerMessage, { type: T }>),
              ),
            `mensagem ${type}`,
          ),
      };
    },

    async connectAccount(person: Person, provider: "claude" | "codex"): Promise<void> {
      const { needsCode } = await person.call<{ needsCode: boolean }>("POST", `/api/providers/${provider}/login`, { method: "default" });
      if (needsCode) await person.call("POST", `/api/providers/${provider}/login/code`, { code: "codigo-bom" });
      await until(async () => {
        const providers = await person.call<{ id: string; account: { connected: boolean } }[]>("GET", "/api/providers");
        return providers.find((item) => item.id === provider)?.account.connected;
      }, `conta ${provider} conectada`);
    },

    /** Espera a resposta da conversa terminar e devolve o estado gravado. */
    async settled(person: Person, id: string): Promise<{ detail: ConversationDetail; answer: Message; text: string }> {
      const detail = await until(async () => {
        const current = await person.call<ConversationDetail>("GET", `/api/conversations/${id}`);
        return current.messages.every((message) => message.status !== "running") ? current : null;
      }, "fim da resposta");
      const answer = detail.messages.find((message) => message.id === detail.conversation.activeLeafId)!;
      const text = answer.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      return { detail, answer, text };
    },

    async restart(): Promise<void> {
      await stack.app.close();
      stack.app = await buildApp(config, db, redis, broker);
      await start(stack.app);
    },

    async close(): Promise<void> {
      await stack.app.close();
      await broker.stopAll();
      for (const key of await redis.keys(`${config.redisPrefix}*`)) await redis.del(key);
      await redis.close();
      await db.end();
      await maintenance.query(`drop database if exists ${name} with (force)`);
      await maintenance.end();
      await rm(root, { recursive: true, force: true });
    },
  };

  async function start(app: FastifyInstance): Promise<void> {
    stack.url = await app.listen({ host: "127.0.0.1", port: 0 });
  }
  await start(stack.app);
  const response = await stack.app.inject({ method: "POST", url: "/api/auth/admin-login", payload: ADMIN });
  const cookie = response.cookies.find((item) => item.name === "lume_admin")!;
  stack.admin = { cookie: `lume_admin=${cookie.value}`, "x-lume-client": "test" };
  const created = await stack.asAdmin<CreateKeyResult>(
    "POST",
    "/api/admin/keys",
    { label: "geral", userId: null, expiresAt: null },
    201,
  );
  stack.key = created.secret;
  return stack;
}
