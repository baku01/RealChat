import { createRequire } from "node:module";
import { stripVTControlCharacters } from "node:util";
import {
  deleteSession,
  listSessions,
  query,
  type PermissionResult,
  type SDKAssistantMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { capture, childEnv, exited, start, stop, toCommand } from "./process.ts";
import {
  askUntilAborted,
  clip,
  LOGIN_TIMEOUT_MS,
  promptWithHistory,
  ProviderError,
  runOrRebuild,
  SessionLostError,
  STOP_GRACE_MS,
  type ErrorCode,
  type LoginFlow,
  type LoginMethod,
  type Provider,
  type TokenUsage,
  type ToolKind,
  type Turn,
  type TurnHost,
  type TurnResult,
} from "./provider.ts";

const Usage = z.object({ input: z.number(), cached: z.number(), output: z.number() });
/** `totals` é o consumo acumulado da sessão, necessário para saber quanto a próxima resposta gastou. */
const Session = z.object({ session: z.string(), message: z.string(), totals: Usage });
type Session = z.infer<typeof Session>;

const AuthStatus = z.object({ loggedIn: z.boolean(), email: z.string().nullish() });

const SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/;
const SESSION_LOST = /No conversation found with session ID|No message found with message\.uuid/;

const ENV = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
};

const TOOL_KINDS: Record<string, ToolKind> = {
  Bash: "command",
  Edit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Read: "read",
  Glob: "search",
  Grep: "search",
  WebFetch: "web",
  WebSearch: "web",
  Agent: "agent",
  Task: "agent",
};
const toolKind = (name: string): ToolKind => TOOL_KINDS[name] ?? "other";

/** Binário original distribuído com o Agent SDK, o mesmo para conversar e para fazer login. */
function bundledBinary(): string {
  const { resolve } = createRequire(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
  const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const file = process.platform === "win32" ? "claude.exe" : "claude";
  try {
    return resolve(`${name}/${file}`);
  } catch {
    throw new ProviderError("not_installed", `Pacote ${name} não instalado`);
  }
}

/** Primeiro link de login da Anthropic na saída do CLI; qualquer outro endereço é ignorado. */
export function findSignInUrl(output: string): string | null {
  for (const [candidate] of stripVTControlCharacters(output).matchAll(/https:\/\/\S+(?=\s)/g)) {
    const url = URL.parse(candidate);
    if (url && !url.username && !url.password && SIGN_IN_HOSTS.test(url.hostname)) return candidate;
  }
  return null;
}

const errorCode = (error: SDKAssistantMessage["error"]): ErrorCode => {
  if (error === "authentication_failed" || error === "oauth_org_not_allowed") return "not_connected";
  if (error === "rate_limit" || error === "billing_error") return "usage_limit";
  return "failed";
};

const NO_USAGE: TokenUsage = { input: 0, cached: 0, output: 0 };

function sessionTotals(result: SDKResultMessage): TokenUsage {
  const totals = { ...NO_USAGE };
  for (const model of Object.values(result.modelUsage)) {
    totals.input += model.inputTokens + model.cacheCreationInputTokens;
    totals.cached += model.cacheReadInputTokens;
    totals.output += model.outputTokens;
  }
  return totals;
}

/**
 * Consumo só desta resposta. Ao continuar uma sessão, o CLI informa o acumulado dela, então o valor
 * anterior é descontado. Num ramo o acumulado anterior é desconhecido: vale o do agente principal.
 */
function turnUsage(result: SDKResultMessage, previous: Session | null, fork: boolean): TokenUsage {
  const totals = sessionTotals(result);
  const before = previous?.totals ?? NO_USAGE;
  const spent = {
    input: totals.input - before.input,
    cached: totals.cached - before.cached,
    output: totals.output - before.output,
  };
  if (!(previous && fork) && Object.values(spent).every((value) => value >= 0)) return spent;
  return {
    input: result.usage.input_tokens + result.usage.cache_creation_input_tokens,
    cached: result.usage.cache_read_input_tokens,
    output: result.usage.output_tokens,
  };
}

function toolOutput(content: unknown): string {
  if (typeof content === "string") return clip(content);
  if (!Array.isArray(content)) return "";
  return clip(content.flatMap((part) => (part?.type === "text" ? [String(part.text)] : [])).join("\n"));
}

export function createClaude(options: { binary?: string } = {}): Provider {
  const binary = () => options.binary ?? process.env.LUME_CLAUDE_BIN ?? bundledBinary();

  async function account() {
    const { code, stdout } = await capture(toCommand(binary()), ["auth", "status", "--json"], childEnv(ENV));
    if (code !== 0) return { connected: false, label: null };
    let output: unknown;
    try {
      output = JSON.parse(stdout);
    } catch {
      return { connected: false, label: null };
    }
    const status = AuthStatus.safeParse(output);
    if (!status.success || !status.data.loggedIn) return { connected: false, label: null };
    return { connected: true, label: status.data.email ?? null };
  }

  /** O código colado vai direto para a entrada do CLI; o Lume não lê nem guarda a credencial. */
  async function startLogin({ method, signal }: { method: LoginMethod; signal: AbortSignal }): Promise<LoginFlow> {
    // BROWSER=true faz o CLI só mostrar o link, sem abrir um navegador no servidor.
    const env = childEnv({ ...ENV, BROWSER: "true" });
    const child = start(toCommand(binary()), ["auth", "login", method === "sso" ? "--sso" : "--claudeai"], { env });
    const limit = AbortSignal.any([signal, AbortSignal.timeout(LOGIN_TIMEOUT_MS)]);
    const cancel = () => stop(child);
    limit.addEventListener("abort", cancel, { once: true });
    if (limit.aborted) cancel();

    const done = exited(child)
      .then(async (code) => {
        if (code !== 0 || !(await account()).connected) throw new ProviderError("login_failed");
      })
      .finally(() => limit.removeEventListener("abort", cancel));
    done.catch(() => {});

    const link = Promise.withResolvers<string>();
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-64 * 1024);
      const url = findSignInUrl(output);
      if (url) link.resolve(url);
    });
    child.stderr.resume();

    const url = await Promise.race([
      link.promise,
      done.then(() => {
        throw new ProviderError("login_failed");
      }),
    ]);
    let submitted = false;
    return {
      url,
      userCode: null,
      submitCode(value) {
        const code = value.trim();
        if (submitted || !code || code.length > 4_096 || /\s/.test(code)) throw new ProviderError("invalid_code");
        submitted = true;
        child.stdin.write(`${code}\n`);
      },
      done,
    };
  }

  async function logout() {
    const { code } = await capture(toCommand(binary()), ["auth", "logout"], childEnv(ENV));
    if (code !== 0) throw new ProviderError("failed");
  }

  async function attempt(turn: Turn, host: TurnHost, previous: Session | null): Promise<TurnResult> {
    const text = previous ? turn.prompt : promptWithHistory(turn);
    const finished = Promise.withResolvers<void>();
    // A entrada fica aberta até a resposta terminar: é por ela que passam permissões e interrupção.
    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
      await finished.promise;
    }

    const abort = new AbortController();
    let forced: NodeJS.Timeout | undefined;
    const forceSoon = () => {
      forced ??= setTimeout(() => abort.abort(), STOP_GRACE_MS);
    };

    let stderr = "";
    const stream = query({
      prompt: prompt(),
      options: {
        abortController: abort,
        pathToClaudeCodeExecutable: binary(),
        cwd: turn.cwd,
        env: childEnv(ENV),
        ...(turn.model ? { model: turn.model } : {}),
        ...(previous && {
          resume: previous.session,
          ...(turn.fork ? { resumeSessionAt: previous.message, forkSession: true } : {}),
        }),
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          ...(turn.instructions ? { append: turn.instructions } : {}),
        },
        // Um repositório enviado pelo usuário não pode trazer ganchos nem permissões próprias.
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "default",
        // Dependem de telas próprias; sem elas o agente pergunta e planeja no próprio texto.
        disallowedTools: ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"],
        includePartialMessages: true,
        thinking: { type: "adaptive", display: "summarized" },
        stderr: (chunk) => {
          stderr = (stderr + chunk).slice(-4_096);
        },
        async canUseTool(name, input, context): Promise<PermissionResult> {
          const canAllowTurn = !context.suppressAlwaysAllowRule && !!context.suggestions?.length;
          const decision = await askUntilAborted(
            host,
            { kind: toolKind(name), name, input, reason: context.decisionReason ?? null, canAllowTurn },
            AbortSignal.any([context.signal, host.signal]),
          );
          if (decision === "deny") return { behavior: "deny", message: "O usuário não autorizou esta ação." };
          if (decision === "allow" || !canAllowTurn) return { behavior: "allow", updatedInput: input };
          // "session" vale só enquanto este processo existir, ou seja, até o fim da resposta.
          const updatedPermissions = context.suggestions!.map((rule) => ({ ...rule, destination: "session" as const }));
          return { behavior: "allow", updatedInput: input, updatedPermissions };
        },
      },
    });

    const onStop = () => {
      stream.interrupt().catch(() => {});
      forceSoon();
    };
    host.signal.addEventListener("abort", onStop, { once: true });
    if (host.signal.aborted) onStop();

    let result: SDKResultMessage | null = null;
    let last: { session: string; message: string } | null = null;
    let failure: TurnResult["error"] = null;
    let streaming = "";
    const streamed = new Set<string>();

    try {
      for await (const message of stream) {
        if (message.type === "stream_event") {
          // Texto de subagentes fica dentro da ferramenta que os iniciou.
          if (message.parent_tool_use_id) continue;
          const { event } = message;
          if (event.type === "message_start") streaming = event.message.id;
          if (event.type !== "content_block_delta") continue;
          const id = `${streaming}:${event.index}`;
          if (event.delta.type === "text_delta") {
            streamed.add(streaming);
            host.emit({ type: "text", id, delta: event.delta.text });
          } else if (event.delta.type === "thinking_delta" && event.delta.thinking) {
            host.emit({ type: "reasoning", id, delta: event.delta.thinking });
          }
        } else if (message.type === "assistant") {
          const main = !message.parent_tool_use_id;
          const texts = message.message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
          if (main && message.error) {
            failure = { code: errorCode(message.error), message: texts.join("\n") || message.error };
            continue;
          }
          if (main) last = { session: message.session_id, message: message.uuid };
          if (main && texts.length > 0 && !streamed.has(message.message.id)) {
            host.emit({ type: "text", id: message.uuid, delta: texts.join("\n") });
          }
          for (const block of message.message.content) {
            if (block.type !== "tool_use") continue;
            host.emit({
              type: "tool_started",
              id: block.id,
              parentId: message.parent_tool_use_id,
              kind: toolKind(block.name),
              name: block.name,
              input: block.input,
            });
          }
        } else if (message.type === "user" && Array.isArray(message.message.content)) {
          for (const block of message.message.content) {
            if (block.type !== "tool_result") continue;
            host.emit({
              type: "tool_finished",
              id: block.tool_use_id,
              ok: !block.is_error,
              output: toolOutput(block.content),
            });
          }
        } else if (message.type === "result") {
          if (message.subtype !== "success" && message.errors.some((error) => SESSION_LOST.test(error))) {
            throw new SessionLostError();
          }
          result = message;
          // Fechar a entrada deixa o CLI sair normalmente e gravar os totais da sessão.
          finished.resolve();
          forceSoon();
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (error instanceof SessionLostError || (!result && SESSION_LOST.test(`${detail}\n${stderr}`))) {
        throw new SessionLostError();
      }
      // Depois do resultado, uma saída forçada do processo não muda a resposta já entregue.
      if (!result && !host.signal.aborted) failure ??= { code: "failed", message: detail };
    } finally {
      finished.resolve();
      clearTimeout(forced);
      host.signal.removeEventListener("abort", onStop);
      stream.close();
    }

    if (!host.signal.aborted && !failure) {
      if (!result) failure = { code: "failed", message: "O Claude Code encerrou sem responder." };
      else if (result.subtype !== "success") {
        failure = { code: "failed", message: result.errors.join("\n") || result.subtype };
      } else if (result.is_error) failure = { code: "failed", message: result.result };
    }
    return {
      status: host.signal.aborted ? "stopped" : failure ? "failed" : "completed",
      session: last && ({ ...last, totals: result ? sessionTotals(result) : (previous?.totals ?? NO_USAGE) } satisfies Session),
      usage: result ? turnUsage(result, previous, turn.fork) : NO_USAGE,
      error: host.signal.aborted ? null : failure,
    };
  }

  return {
    id: "claude",
    account,
    startLogin,
    logout,
    async forget(cwd) {
      for (const { sessionId } of await listSessions({ dir: cwd, includeWorktrees: false })) await deleteSession(sessionId, { dir: cwd });
    },
    run: (turn, host) =>
      runOrRebuild(Session.nullable().catch(null).parse(turn.session), (session) => attempt(turn, host, session)),
  };
}
