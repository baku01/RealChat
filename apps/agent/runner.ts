// Roda dentro do container de cada funcionário: liga a API aos CLIs originais.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Decision, ProviderId, RunnerCommands, RunnerMethods, RunnerNotice } from "@lume/contracts";
import { createPeer } from "@lume/contracts/rpc";
import { createProviders, ProviderError, type LoginFlow } from "./index.ts";

const CTL = process.env.LUME_CTL ?? "/run/lume/ctl.sock";
/** Porta local que leva ao proxy de saída, única rota para fora do container. Definida na imagem. */
const PROXY = process.env.LUME_PROXY_PORT ? Number(process.env.LUME_PROXY_PORT) : null;
const EGRESS = process.env.LUME_EGRESS ?? "/run/lume/egress.sock";
const WORKSPACES = join(homedir(), "workspaces");
const RETRY_MS = 500;

const providers = createProviders();

interface Run {
  abort: AbortController;
  permissions: Map<string, (decision: Decision) => void>;
}

type Handlers = { [M in keyof RunnerMethods]: (params: RunnerMethods[M]["params"]) => Promise<RunnerMethods[M]["result"]> };

/** O id vira nome de pasta, então nada além de um UUID é aceito. */
function workspacePath(id: string): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new ProviderError("failed", "pasta inválida");
  return join(WORKSPACES, id);
}

async function removeWorkspace(id: string): Promise<void> {
  const cwd = workspacePath(id);
  // As sessões saem antes da pasta: se algo falhar, a pasta que sobrou faz a limpeza ser refeita.
  for (const provider of Object.values(providers)) await provider.forget(cwd);
  await rm(cwd, { recursive: true, force: true });
}

function serve(socket: Socket): Promise<void> {
  const runs = new Map<string, Run>();
  const logins = new Map<ProviderId, { abort: AbortController; flow: LoginFlow | null }>();
  const notify = (notice: RunnerNotice) => peer.notify(notice.method, notice.params);

  const handlers: Handlers = {
    account: ({ provider }) => providers[provider].account(),

    async login({ provider, method }) {
      logins.get(provider)?.abort.abort();
      const login = { abort: new AbortController(), flow: null as LoginFlow | null };
      logins.set(provider, login);
      const finish = (error: unknown) => {
        // Um login refeito substitui o anterior, e só o atual interessa ao app.
        if (logins.get(provider) !== login) return;
        logins.delete(provider);
        const code = error === null ? null : error instanceof ProviderError ? error.code : "failed";
        notify({ method: "login_finished", params: { provider, error: code } });
      };
      try {
        const flow = await providers[provider].startLogin({ method, signal: login.abort.signal });
        login.flow = flow;
        flow.done.then(() => finish(null), finish);
        return { url: flow.url, userCode: flow.userCode, needsCode: flow.submitCode !== null };
      } catch (error) {
        if (logins.get(provider) === login) logins.delete(provider);
        throw error;
      }
    },

    async login_code({ provider, code }) {
      const submit = logins.get(provider)?.flow?.submitCode;
      if (!submit) throw new ProviderError("login_failed");
      submit(code);
      return null;
    },

    async login_cancel({ provider }) {
      logins.get(provider)?.abort.abort();
      return null;
    },

    async logout({ provider }) {
      await providers[provider].logout();
      return null;
    },

    async run({ run: id, provider, workspace, ...turn }) {
      const run: Run = { abort: new AbortController(), permissions: new Map() };
      runs.set(id, run);
      try {
        const cwd = workspacePath(workspace);
        await mkdir(cwd, { recursive: true });
        return await providers[provider].run(
          { ...turn, instructions: null, cwd },
          {
            signal: run.abort.signal,
            emit: (event) => notify({ method: "event", params: { run: id, event } }),
            ask(request) {
              const permission = randomUUID();
              const { promise, resolve } = Promise.withResolvers<Decision>();
              run.permissions.set(permission, resolve);
              notify({ method: "permission", params: { run: id, permission, request } });
              return promise;
            },
          },
        );
      } finally {
        runs.delete(id);
      }
    },

    async remove({ workspace }) {
      await removeWorkspace(workspace);
      return null;
    },

    async prune({ keep }) {
      const wanted = new Set(keep);
      const existing = await readdir(WORKSPACES).catch(() => []);
      for (const id of existing) if (/^[0-9a-f-]{36}$/.test(id) && !wanted.has(id)) await removeWorkspace(id);
      return null;
    },
  };

  const commands: { [C in keyof RunnerCommands]: (params: RunnerCommands[C]) => void } = {
    stop: ({ run }) => runs.get(run)?.abort.abort(),
    decide({ run, permission, decision }) {
      const pending = runs.get(run)?.permissions;
      pending?.get(permission)?.(decision);
      pending?.delete(permission);
    },
  };

  const peer = createPeer(socket, socket, {
    notification: (method, params) => commands[method as keyof RunnerCommands]?.(params),
    async request(method, params) {
      const handler = handlers[method as keyof RunnerMethods] as ((params: unknown) => Promise<unknown>) | undefined;
      try {
        return await handler?.(params);
      } catch (error) {
        // A API recebe só o código; o detalhe fica no registro do container.
        if (!(error instanceof ProviderError)) console.error(`${method}:`, error);
        throw new Error(error instanceof ProviderError ? error.code : "failed");
      }
    },
  });

  return new Promise((resolve) => {
    socket.once("close", () => {
      // Sem a API ninguém vê nem autoriza nada, então o que estava em andamento para.
      for (const run of runs.values()) run.abort.abort();
      for (const login of logins.values()) login.abort.abort();
      peer.fail(new Error("conexão encerrada"));
      resolve();
    });
  });
}

function forwardToProxy(port: number): Promise<void> {
  const server = createServer((client) => {
    const proxy = connect(EGRESS);
    client.pipe(proxy).pipe(client);
    client.on("error", () => proxy.destroy()).on("close", () => proxy.destroy());
    proxy.on("error", () => client.destroy()).on("close", () => client.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(port, "127.0.0.1", () => resolve());
  });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(0));

if (PROXY) await forwardToProxy(PROXY);
await mkdir(WORKSPACES, { recursive: true });
while (true) {
  const socket = connect(CTL);
  socket.on("error", () => {});
  await serve(socket);
  await sleep(RETRY_MS);
}
