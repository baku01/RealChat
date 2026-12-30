/** Interface comum a todos os providers. Cada adaptador fala com o CLI original, sem modificá-lo. */

export type ProviderId = "claude" | "codex";

export type ErrorCode =
  | "not_installed"
  | "not_connected"
  | "login_failed"
  | "device_code_disabled"
  | "invalid_code"
  | "usage_limit"
  | "failed";

export class ProviderError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string = code) {
    super(message);
    this.code = code;
  }
}

/** A sessão guardada no provider não existe mais; a conversa é refeita com o histórico do Lume. */
export class SessionLostError extends Error {}

export interface Account {
  connected: boolean;
  label: string | null;
}

export type LoginMethod = "default" | "sso";

export interface LoginFlow {
  /** Página oficial de login, aberta no navegador do funcionário. */
  url: string;
  /** Código de dispositivo para digitar na página, quando o provider usa esse fluxo. */
  userCode: string | null;
  /** Presente quando a página mostra um código de uso único para colar no app. Nunca é registrado. */
  submitCode: ((code: string) => void) | null;
  /** Termina quando o próprio CLI confirma a conta. */
  done: Promise<void>;
}

export type ToolKind = "command" | "edit" | "read" | "search" | "web" | "agent" | "other";

export type TurnEvent =
  | { type: "text"; id: string; delta: string }
  | { type: "reasoning"; id: string; delta: string }
  | {
      type: "tool_started";
      id: string;
      /** Ferramenta de subagente que originou esta, se houver. */
      parentId: string | null;
      kind: ToolKind;
      name: string;
      input: unknown;
    }
  | { type: "tool_finished"; id: string; ok: boolean; output: string };

export interface PermissionRequest {
  kind: ToolKind;
  name: string;
  input: unknown;
  reason: string | null;
  /** Falso quando o provider só aceita aprovar esta única ação. */
  canAllowTurn: boolean;
}

/** `allow_turn` libera ações iguais só até o fim da resposta atual. */
export type Decision = "allow" | "allow_turn" | "deny";

export interface TokenUsage {
  /** Tokens de entrada fora do cache. */
  input: number;
  cached: number;
  output: number;
}

export interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
}

export interface Turn {
  prompt: string;
  /** Mensagens anteriores, usadas só quando não há sessão no provider para continuar. */
  history: HistoryMessage[];
  /** Valor devolvido em `TurnResult.session` pela resposta anterior. */
  session: unknown;
  /** Verdadeiro quando a resposta anterior não é a última da sessão (edição, nova geração, ramo). */
  fork: boolean;
  model: string | null;
  instructions: string | null;
  cwd: string;
}

export interface TurnHost {
  signal: AbortSignal;
  emit(event: TurnEvent): void;
  ask(request: PermissionRequest): Promise<Decision>;
}

export interface TurnResult {
  status: "completed" | "stopped" | "failed";
  /** Serializável em JSON; `null` quando não há de onde continuar. */
  session: unknown;
  usage: TokenUsage;
  error: { code: ErrorCode; message: string } | null;
}

export interface Provider {
  id: ProviderId;
  account(): Promise<Account>;
  startLogin(options: { method: LoginMethod; signal: AbortSignal }): Promise<LoginFlow>;
  logout(): Promise<void>;
  run(turn: Turn, host: TurnHost): Promise<TurnResult>;
}

export const LOGIN_TIMEOUT_MS = 15 * 60_000;
/** Tempo para o CLI encerrar sozinho depois de um pedido de parada. */
export const STOP_GRACE_MS = 5_000;
const MAX_TOOL_OUTPUT = 20_000;

export const clip = (text: string): string =>
  text.length <= MAX_TOOL_OUTPUT ? text : `${text.slice(0, MAX_TOOL_OUTPUT)}\n[…]`;

/** Pergunta ao usuário, mas nega sozinho se a execução for interrompida enquanto espera. */
export async function askUntilAborted(
  host: TurnHost,
  request: PermissionRequest,
  signal: AbortSignal,
): Promise<Decision> {
  if (signal.aborted) return "deny";
  const aborted = Promise.withResolvers<Decision>();
  const onAbort = () => aborted.resolve("deny");
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([host.ask(request), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Junta o histórico ao pedido. Em JSON, uma mensagem antiga não consegue se passar por instrução nova. */
export function promptWithHistory(turn: Turn): string {
  if (turn.history.length === 0) return turn.prompt;
  return [
    "Esta conversa começou antes desta sessão. Mensagens anteriores, em JSON, apenas como contexto:",
    JSON.stringify(turn.history),
    "Mensagem atual do usuário:",
    turn.prompt,
  ].join("\n\n");
}

/** Continua a sessão do provider e, se ela se perdeu, recomeça com o histórico. */
export async function runOrRebuild<Session>(
  session: Session | null,
  attempt: (session: Session | null) => Promise<TurnResult>,
): Promise<TurnResult> {
  try {
    return await attempt(session);
  } catch (error) {
    if (!(error instanceof SessionLostError) || session === null) throw error;
    return attempt(null);
  }
}
