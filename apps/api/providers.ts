import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  Account,
  LoginCodeBody,
  LoginStarted,
  ProviderId,
  ProviderParams,
  ProviderSettingsBody,
  StartLoginBody,
  type AgentErrorCode,
  type ErrorCode,
  type ProviderSettings,
  type ProviderStatus,
  type User,
} from "@lume/contracts";
import { RpcError } from "@lume/contracts/rpc";
import { audit } from "./audit.ts";
import { currentAuth, requireAdmin } from "./auth.ts";
import type { Db } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Hub } from "./hub.ts";
import type { Runner, Runners } from "./runners.ts";

/** Um pouco mais que o limite do próprio login, para o container não ficar ligado se o aviso final se perder. */
const LOGIN_HOLD_MS = 16 * 60_000;

const LOGIN_ERRORS = new Set<string>(["invalid_code", "device_code_disabled", "login_failed"] satisfies (AgentErrorCode & ErrorCode)[]);

interface ProviderRow {
  id: ProviderId;
  enabled: boolean;
  models: string[];
  default_model: string | null;
}

const toSettings = (row: ProviderRow): ProviderSettings => ({
  id: row.id,
  enabled: row.enabled,
  models: row.models,
  defaultModel: row.default_model,
});

export interface ProvidersOptions {
  db: Db;
  hub: Hub;
  runners: Runners;
  log: { warn(detail: object, message: string): void };
}

export function createProviders({ db, hub, runners, log }: ProvidersOptions) {
  /** Logins em andamento, por usuário e provider: cada um mantém o container ligado. */
  const logins = new Map<string, () => void>();
  const keyOf = (userId: string, provider: ProviderId) => `${userId}:${provider}`;

  async function settings(user: User, provider: ProviderId): Promise<ProviderRow> {
    if (!user.features.includes(provider)) throw new AppError("feature_disabled");
    const { rows } = await db.query<ProviderRow>("select * from providers where id = $1", [provider]);
    if (!rows[0]?.enabled) throw new AppError("provider_disabled");
    return rows[0];
  }

  async function saveAccount(userId: string, provider: ProviderId, account: Account): Promise<void> {
    await db.query(
      `insert into provider_accounts (user_id, provider, connected, label) values ($1, $2, $3, $4)
       on conflict (user_id, provider) do update set connected = $3, label = $4, checked_at = now()`,
      [userId, provider, account.connected, account.label],
    );
    hub.publish(userId, { type: "account", provider, account });
  }

  async function call<T>(runner: Runner, run: (runner: Runner) => Promise<T>): Promise<T> {
    try {
      return await run(runner);
    } catch (error) {
      if (!(error instanceof RpcError)) throw error instanceof AppError ? error : new AppError("agent_unavailable");
      throw new AppError(LOGIN_ERRORS.has(error.message) ? (error.message as ErrorCode) : "agent_unavailable");
    }
  }

  const readAccount = async (userId: string, provider: ProviderId, runner: Runner): Promise<Account> => {
    const account = Account.parse(await call(runner, (target) => target.request("account", { provider })));
    await saveAccount(userId, provider, account);
    return account;
  };

  return {
    settings,
    saveAccount,

    /** Confere se o usuário pode conversar com este provider e devolve o modelo que será usado. */
    async authorize(user: User, provider: ProviderId, model: string | null): Promise<string | null> {
      const row = await settings(user, provider);
      if (model !== null && !row.models.includes(model)) throw new AppError("model_not_allowed");
      const { rows } = await db.query<{ connected: boolean }>(
        "select connected from provider_accounts where user_id = $1 and provider = $2",
        [user.id, provider],
      );
      if (!rows[0]?.connected) throw new AppError("provider_not_connected");
      return model ?? row.default_model;
    },

    async list(user: User): Promise<ProviderStatus[]> {
      const { rows } = await db.query<ProviderRow & { connected: boolean | null; label: string | null }>(
        `select p.*, a.connected, a.label from providers p
           left join provider_accounts a on a.provider = p.id and a.user_id = $1
          where p.enabled and p.id = any ($2) order by p.id`,
        [user.id, user.features],
      );
      return rows.map((row) => ({
        id: row.id,
        models: row.models,
        defaultModel: row.default_model,
        account: { connected: row.connected ?? false, label: row.label },
      }));
    },

    async startLogin(user: User, provider: ProviderId, method: "default" | "sso"): Promise<LoginStarted> {
      const key = keyOf(user.id, provider);
      const { runner, release } = await runners.acquire(user.id);
      const timer = setTimeout(() => logins.get(key)?.(), LOGIN_HOLD_MS);
      timer.unref();
      const previous = logins.get(key);
      const end = () => {
        clearTimeout(timer);
        if (logins.get(key) === end) logins.delete(key);
        release();
      };
      logins.set(key, end);
      previous?.();
      try {
        return LoginStarted.parse(await call(runner, (target) => target.request("login", { provider, method })));
      } catch (error) {
        end();
        // Um link fora das páginas oficiais nunca chega ao app.
        throw error instanceof AppError ? error : new AppError("login_failed");
      }
    },

    async submitCode(user: User, provider: ProviderId, code: string): Promise<void> {
      const runner = logins.has(keyOf(user.id, provider)) ? await runners.current(user.id) : null;
      if (!runner) throw new AppError("login_not_started");
      await call(runner, (target) => target.request("login_code", { provider, code }));
    },

    async cancelLogin(user: User, provider: ProviderId): Promise<void> {
      const end = logins.get(keyOf(user.id, provider));
      if (!end) return;
      const runner = await runners.current(user.id);
      await runner?.request("login_cancel", { provider }).catch(() => {});
      end();
    },

    async onLoginFinished(userId: string, provider: ProviderId, error: AgentErrorCode | null): Promise<void> {
      const end = logins.get(keyOf(userId, provider));
      if (!end) return;
      try {
        const runner = error ? null : await runners.current(userId);
        if (runner) {
          const account = await readAccount(userId, provider, runner);
          const { rows } = await db.query<{ email: string }>("select email from users where id = $1", [userId]);
          const actor = rows[0] && { id: userId, email: rows[0].email };
          await audit(db, { action: "provider.connected", actor: actor ?? null, target: provider, detail: { account: account.label } });
        }
        hub.publish(userId, { type: "login_finished", provider, error });
      } catch (cause) {
        log.warn({ err: cause, userId }, "conta não conferida depois do login");
        hub.publish(userId, { type: "login_finished", provider, error: "login_failed" });
      } finally {
        end();
      }
    },

    async refresh(user: User, provider: ProviderId): Promise<Account> {
      const { runner, release } = await runners.acquire(user.id);
      try {
        return await readAccount(user.id, provider, runner);
      } finally {
        release();
      }
    },

    async logout(user: User, provider: ProviderId): Promise<void> {
      const { runner, release } = await runners.acquire(user.id);
      try {
        await call(runner, (target) => target.request("logout", { provider }));
        await saveAccount(user.id, provider, { connected: false, label: null });
      } finally {
        release();
      }
    },
  };
}

export type Providers = ReturnType<typeof createProviders>;

export function providerRoutes(app: FastifyInstance, db: Db, providers: Providers): void {
  function target(request: FastifyRequest): { user: User; provider: ProviderId } {
    const auth = currentAuth(request);
    if (auth.kind !== "app") throw new AppError("forbidden");
    return { user: auth.user, provider: ProviderParams.parse(request.params).provider };
  }

  app.get("/api/providers", async (request): Promise<ProviderStatus[]> => {
    const auth = currentAuth(request);
    if (auth.kind !== "app") throw new AppError("forbidden");
    return providers.list(auth.user);
  });

  app.post("/api/providers/:provider/login", async (request, reply): Promise<LoginStarted> => {
    const { user, provider } = target(request);
    const { method } = StartLoginBody.parse(request.body);
    await providers.settings(user, provider);
    reply.header("cache-control", "no-store");
    return providers.startLogin(user, provider, method);
  });

  // O código de uso único passa direto para o CLI: não é gravado nem registrado.
  app.post("/api/providers/:provider/login/code", async (request, reply) => {
    const { user, provider } = target(request);
    await providers.submitCode(user, provider, LoginCodeBody.parse(request.body).code);
    return reply.code(204).send();
  });

  app.delete("/api/providers/:provider/login", async (request, reply) => {
    const { user, provider } = target(request);
    await providers.cancelLogin(user, provider);
    return reply.code(204).send();
  });

  app.post("/api/providers/:provider/refresh", async (request): Promise<Account> => {
    const { user, provider } = target(request);
    await providers.settings(user, provider);
    return providers.refresh(user, provider);
  });

  app.post("/api/providers/:provider/logout", async (request, reply) => {
    const { user, provider } = target(request);
    await providers.logout(user, provider);
    await audit(db, { action: "provider.disconnected", actor: user, target: provider, ip: request.ip });
    return reply.code(204).send();
  });

  app.get("/api/admin/providers", async (request): Promise<ProviderSettings[]> => {
    requireAdmin(request);
    const { rows } = await db.query<ProviderRow>("select * from providers order by id");
    return rows.map(toSettings);
  });

  app.put("/api/admin/providers/:provider", async (request): Promise<ProviderSettings> => {
    const { user: actor } = requireAdmin(request);
    const { provider } = ProviderParams.parse(request.params);
    const body = ProviderSettingsBody.parse(request.body);
    const { rows } = await db.query<ProviderRow>(
      "update providers set enabled = $2, models = $3, default_model = $4 where id = $1 returning *",
      [provider, body.enabled, body.models, body.defaultModel],
    );
    if (!rows[0]) throw new AppError("not_found");
    await audit(db, { action: "provider.updated", actor, target: provider, detail: { ...body }, ip: request.ip });
    return toSettings(rows[0]);
  });
}
