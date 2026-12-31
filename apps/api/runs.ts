import type { PoolClient } from "pg";
import {
  AgentErrorCode,
  applyEvent,
  blocksText,
  TurnResult,
  type Block,
  type Decision,
  type PendingPermission,
  type PermissionRequest,
  type RunnerNotice,
  type TurnEvent,
  type User,
} from "@lume/contracts";
import { RpcError } from "@lume/contracts/rpc";
import { audit } from "./audit.ts";
import type { Db } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Hub } from "./hub.ts";
import type { Runner, Runners } from "./runners.ts";
import {
  loadConversation,
  loadMessage,
  loadPath,
  toJson,
  type ConversationRow,
} from "./conversation-store.ts";

const MAX_RUNS_PER_USER = 4;
/** Tempo para o runner confirmar uma parada antes de a resposta ser encerrada sem ele. */
const STOP_TIMEOUT_MS = 20_000;
const SAVE_MS = 5_000;
const MAX_REPLY_SIZE = 16 * 1024 * 1024;
/** Só para refazer uma sessão perdida; o começo de uma conversa muito longa fica de fora. */
const MAX_HISTORY = 400_000;
const AUDITED_INPUT = 500;

type Actor = Pick<User, "id" | "email">;

interface Job {
  id: string;
  actor: Actor;
  conversation: ConversationRow;
  model: string | null;
  prompt: string;
  history: { role: "user" | "assistant"; text: string }[];
  session: unknown;
  fork: boolean;
}

interface Active {
  job: Job;
  blocks: Block[];
  seq: number;
  size: number;
  saved: number;
  permissions: Map<string, PermissionRequest>;
  runner: Runner | null;
  stopping: PromiseWithResolvers<void>;
  stopped: boolean;
  finished: Promise<void>;
}

export interface RunsOptions {
  db: Db;
  hub: Hub;
  runners: Runners;
  onDisconnected(userId: string, provider: ConversationRow["provider"]): Promise<void>;
  log: { error(detail: object, message: string): void };
}

const NO_USAGE = { input: 0, cached: 0, output: 0 };

export function createRuns({ db, hub, runners, onDisconnected, log }: RunsOptions) {
  const actives = new Map<string, Active>();
  const ofConversation = (id: string) => [...actives.values()].find((active) => active.job.conversation.id === id);

  /** Prepara a resposta dentro da transação que grava a mensagem; `launch` a inicia depois de confirmada. */
  async function prepare(
    client: PoolClient,
    actor: Actor,
    conversation: ConversationRow,
    userMessageId: string,
    model: string | null,
  ): Promise<Job> {
    await client.query("select 1 from users where id = $1 for no key update", [actor.id]);
    const running = await client.query(
      `select 1 from messages m join conversations c on c.id = m.conversation_id
        where c.user_id = $1 and m.status = 'running'`,
      [actor.id],
    );
    if ((running.rowCount ?? 0) >= MAX_RUNS_PER_USER) throw new AppError("too_many_runs");

    const path = await loadPath(client, conversation.id, userMessageId);
    const question = path.at(-1);
    if (question?.role !== "user") throw new AppError("not_found");
    const previous = path.at(-2);
    const history: Job["history"] = [];
    let size = 0;
    for (const message of path.slice(0, -1).reverse()) {
      size += message.text.length;
      if (size > MAX_HISTORY) break;
      if (message.text) history.unshift({ role: message.role, text: message.text });
    }
    if (previous?.provider_ref) {
      await client.query("update messages set provider_ref_used = true where id = $1", [previous.id]);
    }
    const { rows } = await client.query<{ id: string }>(
      "insert into messages (conversation_id, parent_id, role, status) values ($1, $2, 'assistant', 'running') returning id",
      [conversation.id, userMessageId],
    );
    const id = rows[0]!.id;
    await client.query("insert into runs (id, user_id, conversation_id, provider, model) values ($1, $2, $3, $4, $5)", [
      id,
      actor.id,
      conversation.id,
      conversation.provider,
      model,
    ]);
    await client.query("update conversations set active_leaf_id = $2, updated_at = now() where id = $1", [
      conversation.id,
      id,
    ]);
    return {
      id,
      actor,
      conversation,
      model,
      prompt: question.text,
      history,
      session: previous?.provider_ref ?? null,
      // Se outra resposta já continuou daqui, a sessão andou e precisa ser ramificada.
      fork: previous?.provider_ref_used ?? false,
    };
  }

  const publishConversation = async (userId: string, id: string) => {
    const row = await loadConversation(db, userId, id);
    if (row) hub.publish(userId, { type: "conversation", conversation: row.conversation });
  };

  function launch(job: Job): void {
    const active: Active = {
      job,
      blocks: [],
      seq: 0,
      size: 0,
      saved: 0,
      permissions: new Map(),
      runner: null,
      stopping: Promise.withResolvers(),
      stopped: false,
      finished: Promise.resolve(),
    };
    actives.set(job.id, active);
    active.finished = execute(active).catch((error: unknown) => {
      log.error({ err: error, run: job.id }, "falha ao encerrar a execução");
    });
  }

  async function execute(active: Active): Promise<void> {
    const { job } = active;
    const save = setInterval(() => {
      if (active.saved === active.seq) return;
      active.saved = active.seq;
      db.query("update messages set blocks = $2 where id = $1 and status = 'running'", [
        job.id,
        toJson(active.blocks),
      ]).catch((error: unknown) => log.error({ err: error, run: job.id }, "resposta parcial não gravada"));
    }, SAVE_MS);
    try {
      await finish(active, await ask(active));
    } finally {
      clearInterval(save);
      actives.delete(job.id);
    }
    await publishConversation(job.actor.id, job.conversation.id);
  }

  async function ask(active: Active): Promise<TurnResult> {
    const { job } = active;
    const stopped: TurnResult = { status: "stopped", session: null, usage: NO_USAGE, error: null };
    const failed = (code: AgentErrorCode): TurnResult =>
      active.stopped ? stopped : { ...stopped, status: "failed", error: { code, message: "" } };

    let acquired;
    try {
      acquired = await runners.acquire(job.actor.id);
    } catch (error) {
      if (!(error instanceof AppError)) log.error({ err: error, run: job.id }, "container indisponível");
      return failed("unavailable");
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      if (active.stopped) return stopped;
      active.runner = acquired.runner;
      const answer = acquired.runner.request("run", {
        run: job.id,
        provider: job.conversation.provider,
        workspace: job.conversation.workspace_id,
        prompt: job.prompt,
        history: job.history,
        session: job.session,
        fork: job.fork,
        model: job.model,
      });
      const givenUp = active.stopping.promise.then(
        () => new Promise<TurnResult>((resolve) => (timer = setTimeout(() => resolve(stopped), STOP_TIMEOUT_MS))),
      );
      const result = TurnResult.safeParse(await Promise.race([answer, givenUp]));
      return result.success ? result.data : failed("failed");
    } catch (error) {
      if (!(error instanceof RpcError)) return failed("interrupted");
      return failed(AgentErrorCode.safeParse(error.message).data ?? "failed");
    } finally {
      clearTimeout(timer);
      active.runner = null;
      acquired.release();
    }
  }

  async function finish(active: Active, result: TurnResult): Promise<void> {
    const { job } = active;
    const error = result.error && { ...result.error, message: result.error.message.slice(0, 2_000) };
    const store = (blocks: Block[], session: unknown) =>
      db.query(
        "update messages set status = $2, blocks = $3, text = $4, error = $5, provider_ref = $6 where id = $1",
        [
          job.id,
          result.status,
          toJson(blocks),
          blocksText(blocks).replaceAll("\0", ""),
          error && toJson(error),
          session ? toJson(session) : null,
        ],
      );
    await store(active.blocks, result.session).catch(async (cause: unknown) => {
      // Um conteúdo que o banco recusa não pode deixar a conversa travada como "em andamento".
      log.error({ err: cause, run: job.id }, "resposta não gravada");
      await store([], null);
    });
    await db.query(
      "update runs set finished_at = now(), input_tokens = $2, cached_tokens = $3, output_tokens = $4 where id = $1",
      [job.id, result.usage.input, result.usage.cached, result.usage.output],
    );
    await audit(db, {
      action: "agent.finished",
      actor: job.actor,
      target: job.conversation.id,
      detail: { provider: job.conversation.provider, model: job.model, status: result.status, tokens: result.usage },
    });
    if (error?.code === "not_connected") await onDisconnected(job.actor.id, job.conversation.provider);
    for (const id of active.permissions.keys()) {
      hub.publish(job.actor.id, { type: "permission_closed", conversationId: job.conversation.id, id });
    }
    active.permissions.clear();
    const message = await loadMessage(db, job.id);
    if (message) hub.publish(job.actor.id, { type: "message", message: { ...message, seq: active.seq } });
  }

  function stop(active: Active): void {
    if (active.stopped) return;
    active.stopped = true;
    active.runner?.notify("stop", { run: active.job.id });
    active.stopping.resolve();
  }

  function onEvent(active: Active, event: TurnEvent): void {
    const { job } = active;
    active.size += JSON.stringify(event).length;
    // Um processo fora de controle no container não pode encher a memória da API.
    if (active.size > MAX_REPLY_SIZE) return stop(active);
    active.blocks = applyEvent(active.blocks, event);
    active.seq++;
    hub.publish(job.actor.id, {
      type: "event",
      conversationId: job.conversation.id,
      messageId: job.id,
      seq: active.seq,
      event,
    });
    if (event.type !== "tool_started" || event.kind === "read" || event.kind === "search") return;
    record(active, "agent.tool", { kind: event.kind, tool: event.name, input: describe(event.input) });
  }

  const describe = (input: unknown) => toJson(input ?? null).slice(0, AUDITED_INPUT).toWellFormed();
  const record = ({ job }: Active, action: string, detail: Record<string, unknown>) =>
    audit(db, { action, actor: job.actor, target: job.conversation.id, detail }).catch((error: unknown) =>
      log.error({ err: error, run: job.id }, "auditoria não gravada"),
    );

  return {
    prepare,
    launch,
    active: (messageId: string) => actives.get(messageId) ?? null,

    pending(conversationId: string): PendingPermission[] {
      const active = ofConversation(conversationId);
      if (!active) return [];
      return [...active.permissions].map(([id, request]) => ({ id, conversationId, messageId: active.job.id, request }));
    },

    /** O runner só fala das execuções do dono do socket por onde ele chegou. */
    onNotice(userId: string, notice: Extract<RunnerNotice, { method: "event" | "permission" }>): void {
      const active = actives.get(notice.params.run);
      if (!active || active.job.actor.id !== userId) return;
      if (notice.method === "event") return onEvent(active, notice.params.event);
      const { permission: id, request } = notice.params;
      if (active.stopped || active.permissions.size >= 50) return;
      active.permissions.set(id, request);
      const { conversation } = active.job;
      const permission = { id, conversationId: conversation.id, messageId: active.job.id, request };
      hub.publish(userId, { type: "permission", permission });
    },

    decide(conversationId: string, permission: string, decision: Decision): void {
      const active = ofConversation(conversationId);
      const request = active?.permissions.get(permission);
      if (!active || !request) throw new AppError("not_found");
      active.permissions.delete(permission);
      active.runner?.notify("decide", { run: active.job.id, permission, decision });
      hub.publish(active.job.actor.id, { type: "permission_closed", conversationId, id: permission });
      void record(active, "agent.permission", { tool: request.name, input: describe(request.input), decision });
    },

    async stop(conversationId: string, options: { wait?: boolean } = {}): Promise<void> {
      const active = ofConversation(conversationId);
      if (!active) return;
      stop(active);
      if (options.wait) await active.finished;
    },

    async stopUser(userId: string): Promise<void> {
      const mine = [...actives.values()].filter((active) => active.job.actor.id === userId);
      mine.forEach(stop);
      await Promise.all(mine.map((active) => active.finished));
    },

    /** Respostas que estavam em andamento quando a API parou. */
    async recover(): Promise<void> {
      await db.query("update messages set status = 'failed', error = $1 where status = 'running'", [
        toJson({ code: "interrupted", message: "" }),
      ]);
    },

    async drain(): Promise<void> {
      await Promise.all([...actives.values()].map((active) => active.finished));
    },
  };
}

export type Runs = ReturnType<typeof createRuns>;
