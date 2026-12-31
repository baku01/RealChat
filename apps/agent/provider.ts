/** Interface comum a todos os providers. Cada adaptador fala com o CLI original, sem modificá-lo. */
import {
  MAX_TOOL_OUTPUT,
  type Account,
  type AgentErrorCode,
  type Decision,
  type HistoryMessage,
  type LoginMethod,
  type PermissionRequest,
  type ProviderId,
  type TurnEvent,
  type TurnResult,
} from "@lume/contracts";

export type {
  Account,
  AgentErrorCode as ErrorCode,
  Decision,
  HistoryMessage,
  LoginMethod,
  PermissionRequest,
  ProviderId,
  TokenUsage,
  ToolKind,
  TurnEvent,
  TurnResult,
} from "@lume/contracts";

export class ProviderError extends Error {
  readonly code: AgentErrorCode;
  constructor(code: AgentErrorCode, message: string = code) {
    super(message);
    this.code = code;
  }
}

/** A sessão guardada no provider não existe mais; a conversa é refeita com o histórico do Lume. */
export class SessionLostError extends Error {}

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

export interface Provider {
  id: ProviderId;
  account(): Promise<Account>;
  startLogin(options: { method: LoginMethod; signal: AbortSignal }): Promise<LoginFlow>;
  logout(): Promise<void>;
  run(turn: Turn, host: TurnHost): Promise<TurnResult>;
  /** Apaga as sessões que o CLI guardou para esta pasta de trabalho. */
  forget(cwd: string): Promise<void>;
}

export const LOGIN_TIMEOUT_MS = 15 * 60_000;
/** Tempo para o CLI encerrar sozinho depois de um pedido de parada. */
export const STOP_GRACE_MS = 5_000;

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
