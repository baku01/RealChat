import { z } from "zod";
import { RpcError, startRpc, type RpcClient, type RpcHandlers } from "./json-rpc.ts";
import { childEnv, toCommand } from "./process.ts";
import {
  askUntilAborted,
  clip,
  LOGIN_TIMEOUT_MS,
  promptWithHistory,
  ProviderError,
  runOrRebuild,
  SessionLostError,
  STOP_GRACE_MS,
  type Decision,
  type ErrorCode,
  type LoginFlow,
  type Provider,
  type TokenUsage,
  type ToolKind,
  type Turn,
  type TurnHost,
  type TurnResult,
} from "./provider.ts";

const Session = z.object({ thread: z.string(), turn: z.string() });
type Session = z.infer<typeof Session>;

const LoginStarted = z.object({
  loginId: z.string(),
  verificationUrl: z.url({ protocol: /^https$/ }),
  userCode: z.string().trim().min(1).max(256),
});

const DEVICE_CODE_DISABLED = /device code login is not enabled|device code request failed with status 40[34]/i;

const ARGS = [
  "app-server",
  // Só a conta ChatGPT do funcionário; chave de API não é aceita.
  "-c", 'forced_login_method="chatgpt"',
  "-c", 'cli_auth_credentials_store="file"',
  "-c", "check_for_update_on_startup=false",
  "-c", "analytics.enabled=false",
];

const DECISIONS: Record<Decision, string> = { allow: "accept", allow_turn: "acceptForSession", deny: "decline" };

const LIMIT_ERRORS = new Set([
  "usageLimitExceeded",
  "rateLimitExceeded",
  "sessionBudgetExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
]);

function errorCode(info: unknown): ErrorCode {
  if (info === "unauthorized") return "not_connected";
  return typeof info === "string" && LIMIT_ERRORS.has(info) ? "usage_limit" : "failed";
}

interface Tool {
  kind: ToolKind;
  name: string;
  input: unknown;
}

/** Itens do Codex que aparecem como ferramenta; os demais são texto ou controle interno. */
function toTool(item: any): Tool | null {
  switch (item.type) {
    case "commandExecution":
      return { kind: "command", name: "command", input: { command: item.command, cwd: item.cwd } };
    case "fileChange":
      return { kind: "edit", name: "edit", input: { changes: item.changes } };
    case "mcpToolCall":
      return { kind: "other", name: `${item.server}.${item.tool}`, input: item.arguments };
    case "webSearch":
      return { kind: "web", name: "web_search", input: { query: item.query } };
    case "collabAgentToolCall":
      return { kind: "agent", name: String(item.tool), input: { prompt: item.prompt } };
    default:
      return null;
  }
}

function toolOutput(item: any): string {
  if (item.type === "commandExecution") return clip(item.aggregatedOutput ?? "");
  if (item.type !== "mcpToolCall") return "";
  if (item.error) return clip(String(item.error.message ?? ""));
  const content: any[] = item.result?.content ?? [];
  return clip(content.flatMap((part) => (part?.type === "text" ? [String(part.text)] : [])).join("\n"));
}

const refuseRequests: RpcHandlers["request"] = async () => undefined;

export function createCodex(options: { binary?: string } = {}): Provider {
  async function connect(handlers: Partial<RpcHandlers>, cwd?: string): Promise<RpcClient> {
    const command = toCommand(options.binary ?? process.env.LUME_CODEX_BIN ?? "codex");
    const client = startRpc(
      command,
      ARGS,
      { env: childEnv(), ...(cwd ? { cwd } : {}) },
      { notification: () => {}, request: refuseRequests, ...handlers },
    );
    try {
      await client.request("initialize", {
        clientInfo: { name: "lume", title: "Lume", version: "0.1.0" },
        capabilities: { experimentalApi: false, requestAttestation: false },
      });
      client.notify("initialized");
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  async function readAccount(client: RpcClient) {
    const { account } = await client.request("account/read", { refreshToken: false });
    if (account?.type !== "chatgpt") return { connected: false, label: null };
    return { connected: true, label: typeof account.email === "string" ? account.email : null };
  }

  async function account() {
    const client = await connect({});
    try {
      return await readAccount(client);
    } finally {
      client.close();
    }
  }

  const loginError = (message: unknown) =>
    new ProviderError(
      typeof message === "string" && DEVICE_CODE_DISABLED.test(message) ? "device_code_disabled" : "login_failed",
    );

  /** O Codex só oferece um fluxo com conta ChatGPT, que já inclui o SSO da organização. */
  async function startLogin({ signal }: { signal: AbortSignal }): Promise<LoginFlow> {
    interface Completed {
      loginId: string | null;
      success: boolean;
      error: string | null;
    }
    // O aviso de conclusão pode chegar antes da resposta que informa o `loginId`.
    const early: Completed[] = [];
    let onCompleted = (event: Completed) => void early.push(event);
    const client = await connect({
      notification(method, params) {
        if (method === "account/login/completed") onCompleted(params);
      },
    });

    let started: z.infer<typeof LoginStarted>;
    try {
      started = LoginStarted.parse(await client.request("account/login/start", { type: "chatgptDeviceCode" }));
    } catch (error) {
      client.close();
      if (error instanceof ProviderError) throw error;
      throw loginError(error instanceof RpcError ? error.message : null);
    }

    const completed = Promise.withResolvers<Completed>();
    onCompleted = (event) => {
      if (event.loginId === started.loginId) completed.resolve(event);
    };
    early.forEach(onCompleted);

    const limit = AbortSignal.any([signal, AbortSignal.timeout(LOGIN_TIMEOUT_MS)]);
    const cancel = () => {
      client.request("account/login/cancel", { loginId: started.loginId }).catch(() => {});
      completed.reject(new ProviderError("login_failed"));
    };
    limit.addEventListener("abort", cancel, { once: true });
    if (limit.aborted) cancel();

    const done = Promise.race([completed.promise, client.closed])
      .then(async (event) => {
        if (!event.success) throw loginError(event.error);
        if (!(await readAccount(client)).connected) throw new ProviderError("login_failed");
      })
      .finally(() => {
        limit.removeEventListener("abort", cancel);
        client.close();
      });
    done.catch(() => {});
    return { url: started.verificationUrl, userCode: started.userCode, submitCode: null, done };
  }

  async function logout() {
    const client = await connect({});
    try {
      await client.request("account/logout");
    } finally {
      client.close();
    }
  }

  async function attempt(turn: Turn, host: TurnHost, previous: Session | null): Promise<TurnResult> {
    let threadId = "";
    let turnId = "";
    let tokenEvents: any[] = [];
    const streamed = new Set<string>();
    const tools = new Map<string, Tool>();
    const completed = Promise.withResolvers<{ id: string; status: string; error: any }>();

    const onItem = (item: any, done: boolean) => {
      if (item.type === "agentMessage" && done && item.text && !streamed.has(item.id)) {
        host.emit({ type: "text", id: item.id, delta: item.text });
      }
      const tool = toTool(item);
      if (!tool) return;
      if (!tools.has(item.id)) host.emit({ type: "tool_started", id: item.id, parentId: null, ...tool });
      tools.set(item.id, tool);
      if (!done) return;
      const ok = item.status !== "failed" && item.status !== "declined";
      host.emit({ type: "tool_finished", id: item.id, ok, output: toolOutput(item) });
    };

    const turnUsage = (): TokenUsage => {
      const usage: TokenUsage = { input: 0, cached: 0, output: 0 };
      const counted = new Map<string, number>();
      for (const params of tokenEvents) {
        // Outras threads são subagentes deste turno; outro turno da mesma thread é consumo antigo.
        if (params.threadId === threadId && params.turnId !== turnId) continue;
        const { total, last } = params.tokenUsage;
        // O Codex repete o último aviso quando só os limites do plano mudam.
        if (counted.get(params.threadId) === total.totalTokens) continue;
        counted.set(params.threadId, total.totalTokens);
        usage.input += last.inputTokens - last.cachedInputTokens;
        usage.cached += last.cachedInputTokens;
        usage.output += last.outputTokens;
      }
      return usage;
    };

    const client = await connect(
      {
        notification(method, params) {
          if (method === "thread/tokenUsage/updated") return void tokenEvents.push(params);
          if (!threadId || params?.threadId !== threadId) return;
          switch (method) {
            case "item/agentMessage/delta":
              streamed.add(params.itemId);
              return host.emit({ type: "text", id: params.itemId, delta: params.delta });
            case "item/reasoning/summaryTextDelta":
              return host.emit({ type: "reasoning", id: `${params.itemId}:${params.summaryIndex}`, delta: params.delta });
            case "item/started":
              return onItem(params.item, false);
            case "item/completed":
              return onItem(params.item, true);
            case "turn/completed":
              return completed.resolve(params.turn);
          }
        },
        async request(method, params) {
          const known = tools.get(params?.itemId);
          let tool: Tool;
          if (method === "item/commandExecution/requestApproval") {
            const input = { command: params.command ?? null, cwd: params.cwd ?? null };
            tool = { kind: "command", name: "command", input };
          } else if (method === "item/fileChange/requestApproval") {
            tool = known ?? { kind: "edit", name: "edit", input: { root: params.grantRoot ?? null } };
          } else return undefined;
          const request = { ...tool, reason: params.reason ?? null, canAllowTurn: true };
          return { decision: DECISIONS[await askUntilAborted(host, request, host.signal)] };
        },
      },
      turn.cwd,
    );

    let forced: NodeJS.Timeout | undefined;
    const onStop = () => {
      // Antes de o turno existir não há o que interromper; o pedido é refeito logo depois do início.
      if (turnId) client.request("turn/interrupt", { threadId, turnId }).catch(() => {});
      forced ??= setTimeout(() => client.close(), STOP_GRACE_MS);
    };
    host.signal.addEventListener("abort", onStop, { once: true });

    const finish = (status: TurnResult["status"], error: TurnResult["error"]): TurnResult => ({
      status,
      session: turnId ? ({ thread: threadId, turn: turnId } satisfies Session) : null,
      usage: turnUsage(),
      error,
    });

    try {
      if (!(await readAccount(client)).connected) {
        return finish("failed", { code: "not_connected", message: "Conta não conectada." });
      }
      const settings = {
        cwd: turn.cwd,
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.instructions ? { developerInstructions: turn.instructions } : {}),
        // O container já isola a execução; o que precisa de confirmação continua sendo perguntado.
        approvalPolicy: "untrusted",
        sandbox: "danger-full-access",
      };
      if (previous) {
        const [method, params] = turn.fork
          ? ["thread/fork", { threadId: previous.thread, lastTurnId: previous.turn }]
          : ["thread/resume", { threadId: previous.thread }];
        const opened = await client.request(method, { ...params, ...settings }).catch((error) => {
          throw error instanceof RpcError ? new SessionLostError() : error;
        });
        threadId = opened.thread.id;
      } else {
        threadId = (await client.request("thread/start", settings)).thread.id;
      }
      if (host.signal.aborted) return finish("stopped", null);

      // Ao abrir uma sessão antiga, o Codex avisa o consumo que ela já tinha.
      tokenEvents = [];
      const started = await client.request("turn/start", {
        threadId,
        input: [{ type: "text", text: previous ? turn.prompt : promptWithHistory(turn), text_elements: [] }],
        sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" },
        summary: "auto",
      });
      turnId = started.turn.id;
      if (host.signal.aborted) onStop();

      const { status, error } = await Promise.race([completed.promise, client.closed]);
      if (host.signal.aborted || status === "interrupted") return finish("stopped", null);
      if (status === "completed") return finish("completed", null);
      return finish("failed", { code: errorCode(error?.codexErrorInfo), message: error?.message ?? "" });
    } catch (error) {
      if (error instanceof SessionLostError) throw error;
      if (host.signal.aborted) return finish("stopped", null);
      const code = error instanceof ProviderError ? error.code : "failed";
      return finish("failed", { code, message: error instanceof Error ? error.message : String(error) });
    } finally {
      clearTimeout(forced);
      host.signal.removeEventListener("abort", onStop);
      client.close();
    }
  }

  async function forget(cwd: string): Promise<void> {
    const client = await connect({});
    try {
      for (const archived of [false, true]) {
        let cursor: string | null = null;
        do {
          // Sem estes filtros, o Codex lista só as sessões interativas do provider atual.
          const page: { data: { id: string }[]; nextCursor: string | null } = await client.request("thread/list", {
            cwd,
            cursor,
            archived,
            limit: 100,
            modelProviders: [],
            sourceKinds: ["appServer", "exec", "cli", "subAgent", "unknown"],
          });
          for (const thread of page.data) await client.request("thread/delete", { threadId: thread.id });
          cursor = page.nextCursor;
        } while (cursor);
      }
    } finally {
      client.close();
    }
  }

  return {
    id: "codex",
    account,
    startLogin,
    logout,
    forget,
    run: (turn, host) =>
      runOrRebuild(Session.nullable().catch(null).parse(turn.session), (session) => attempt(turn, host, session)),
  };
}
