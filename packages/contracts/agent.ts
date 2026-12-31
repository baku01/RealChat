// Vocabulário dos providers, falado pelo runner, pela API e pelo app.
// O container é território do usuário, então a API valida com estes esquemas tudo o que vem de lá.
import { z } from "zod";

export const ProviderId = z.enum(["claude", "codex"]);
export type ProviderId = z.infer<typeof ProviderId>;

/** Nome do programa original que cada provider usa. */
export const PROVIDER_NAMES: Record<ProviderId, string> = { claude: "Claude Code", codex: "Codex" };

export const AgentErrorCode = z.enum([
  "not_installed",
  "not_connected",
  "login_failed",
  "device_code_disabled",
  "invalid_code",
  "usage_limit",
  /** O container ou o servidor caiu no meio da resposta. */
  "interrupted",
  /** O container não ficou pronto. */
  "unavailable",
  "failed",
]);
export type AgentErrorCode = z.infer<typeof AgentErrorCode>;

export const Account = z.object({ connected: z.boolean(), label: z.string().max(320).nullable() });
export type Account = z.infer<typeof Account>;

export const LoginMethod = z.enum(["default", "sso"]);
export type LoginMethod = z.infer<typeof LoginMethod>;

const SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com|openai\.com|chatgpt\.com)$/;

/** O app abre este link no navegador do funcionário, por isso só valem as páginas oficiais de login. */
const SignInUrl = z.string().max(8_192).refine((value) => {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && !url.port && SIGN_IN_HOSTS.test(url.hostname);
}, "host");

export const LoginStarted = z.object({
  url: SignInUrl,
  /** Código de dispositivo para digitar na página. */
  userCode: z.string().max(256).nullable(),
  /** A página mostra um código de uso único que precisa ser colado no app. */
  needsCode: z.boolean(),
});
export type LoginStarted = z.infer<typeof LoginStarted>;

export const ToolKind = z.enum(["command", "edit", "read", "search", "web", "agent", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;

const Id = z.string().min(1).max(200);
const Delta = z.string().max(1_000_000);
export const MAX_TOOL_OUTPUT = 20_000;

export const TurnEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), id: Id, delta: Delta }),
  z.object({ type: z.literal("reasoning"), id: Id, delta: Delta }),
  z.object({
    type: z.literal("tool_started"),
    id: Id,
    /** Ferramenta de subagente que originou esta, se houver. */
    parentId: Id.nullable(),
    kind: ToolKind,
    name: z.string().max(200),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal("tool_finished"),
    id: Id,
    ok: z.boolean(),
    output: z.string().max(MAX_TOOL_OUTPUT + 100),
  }),
]);
export type TurnEvent = z.infer<typeof TurnEvent>;

export const PermissionRequest = z.object({
  kind: ToolKind,
  name: z.string().max(200),
  input: z.unknown(),
  reason: z.string().max(10_000).nullable(),
  /** Falso quando o provider só aceita aprovar esta única ação. */
  canAllowTurn: z.boolean(),
});
export type PermissionRequest = z.infer<typeof PermissionRequest>;

/** `allow_turn` libera ações iguais só até o fim da resposta atual. */
export const Decision = z.enum(["allow", "allow_turn", "deny"]);
export type Decision = z.infer<typeof Decision>;

const Tokens = z.number().int().min(0).max(1e12);
export const TokenUsage = z.object({
  /** Tokens de entrada fora do cache. */
  input: Tokens,
  cached: Tokens,
  output: Tokens,
});
export type TokenUsage = z.infer<typeof TokenUsage>;

export interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
}

export const TurnResult = z.object({
  status: z.enum(["completed", "stopped", "failed"]),
  /** Referência da sessão no provider, opaca para a API; `null` quando não há de onde continuar. */
  session: z.unknown(),
  usage: TokenUsage,
  error: z.object({ code: AgentErrorCode, message: z.string() }).nullable(),
});
export type TurnResult = z.infer<typeof TurnResult>;

/** Parte de uma resposta, na ordem em que apareceu. */
export type Block =
  | { type: "text"; id: string; text: string }
  | { type: "reasoning"; id: string; text: string }
  | {
      type: "tool";
      id: string;
      parentId: string | null;
      kind: ToolKind;
      name: string;
      input: unknown;
      /** `null` enquanto a ferramenta não terminou. */
      ok: boolean | null;
      output: string;
    };

/** Soma um evento à resposta. A API e o app usam a mesma função, então chegam ao mesmo resultado. */
export function applyEvent(blocks: readonly Block[], event: TurnEvent): Block[] {
  switch (event.type) {
    case "text":
    case "reasoning": {
      const index = blocks.findLastIndex((block) => block.id === event.id && block.type === event.type);
      const found = blocks[index];
      if (!found || found.type === "tool") return [...blocks, { type: event.type, id: event.id, text: event.delta }];
      return blocks.with(index, { ...found, text: found.text + event.delta });
    }
    case "tool_started": {
      const { type: _type, ...tool } = event;
      return [...blocks, { type: "tool", ...tool, ok: null, output: "" }];
    }
    case "tool_finished": {
      const index = blocks.findLastIndex((block) => block.id === event.id && block.type === "tool");
      const found = blocks[index];
      if (found?.type !== "tool") return [...blocks];
      return blocks.with(index, { ...found, ok: event.ok, output: event.output });
    }
  }
}

export const blocksText = (blocks: readonly Block[]): string =>
  blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");

/** Pedidos da API ao runner, pelo socket exclusivo de cada usuário. */
export interface RunnerMethods {
  account: { params: { provider: ProviderId }; result: Account };
  login: { params: { provider: ProviderId; method: LoginMethod }; result: LoginStarted };
  login_code: { params: { provider: ProviderId; code: string }; result: null };
  login_cancel: { params: { provider: ProviderId }; result: null };
  logout: { params: { provider: ProviderId }; result: null };
  /** Só responde quando a execução termina; o andamento chega por `event` e `permission`. */
  run: {
    params: {
      run: string;
      provider: ProviderId;
      workspace: string;
      prompt: string;
      history: HistoryMessage[];
      session: unknown;
      fork: boolean;
      model: string | null;
    };
    result: TurnResult;
  };
  /** Apaga a pasta e as sessões de uma conversa excluída. */
  remove: { params: { workspace: string }; result: null };
  /** O mesmo, para tudo o que foi excluído enquanto o container estava parado. */
  prune: { params: { keep: string[] }; result: null };
}

/** Avisos do runner à API. */
export const RunnerNotice = z.discriminatedUnion("method", [
  z.object({ method: z.literal("event"), params: z.object({ run: z.uuid(), event: TurnEvent }) }),
  z.object({
    method: z.literal("permission"),
    params: z.object({ run: z.uuid(), permission: z.uuid(), request: PermissionRequest }),
  }),
  z.object({
    method: z.literal("login_finished"),
    params: z.object({ provider: ProviderId, error: AgentErrorCode.nullable() }),
  }),
]);
export type RunnerNotice = z.infer<typeof RunnerNotice>;

/** Avisos da API ao runner, sem resposta. */
export interface RunnerCommands {
  stop: { run: string };
  decide: { run: string; permission: string; decision: Decision };
}
