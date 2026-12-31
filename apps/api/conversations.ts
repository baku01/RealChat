import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ConversationQuery,
  CreateConversationBody,
  DecisionBody,
  IdParams,
  MAX_MESSAGE,
  MessageRefBody,
  PermissionParams,
  SendMessageBody,
  ShareBody,
  UpdateConversationBody,
  type Conversation,
  type ConversationDetail,
  type ConversationPage,
  type Message,
  type Person,
  type User,
} from "@lume/contracts";
import { audit } from "./audit.ts";
import { currentAuth } from "./auth.ts";
import {
  CONVERSATION_QUERY,
  loadConversation,
  loadPath,
  toConversation,
  toJson,
  toMessage,
  type ConversationRow,
  type MessageRow,
} from "./conversation-store.ts";
import { transaction, type Db, type Queryable } from "./db.ts";
import { AppError, isUniqueViolation } from "./errors.ts";
import type { Hub } from "./hub.ts";
import type { Providers } from "./providers.ts";
import type { Runners } from "./runners.ts";
import type { Runs } from "./runs.ts";

const PAGE = 50;
const TITLE_LENGTH = 80;
/** Um caractere pode ocupar até seis bytes no JSON. */
const MESSAGE_BODY = { bodyLimit: MAX_MESSAGE * 6 + 1_024 };

function titleFrom(text: string): string {
  const line = text.trim().split("\n", 1)[0]!.replace(/\s+/g, " ").replaceAll("\0", "").toWellFormed();
  const characters = [...line];
  return characters.length <= TITLE_LENGTH ? line || "…" : `${characters.slice(0, TITLE_LENGTH - 1).join("").trimEnd()}…`;
}

const requireShare = (user: User) => {
  if (!user.features.includes("share")) throw new AppError("feature_disabled");
};

/** Só o app conversa: a sessão do painel serve apenas para administrar. */
function appUser(request: FastifyRequest): User {
  const auth = currentAuth(request);
  if (auth.kind !== "app") throw new AppError("forbidden");
  return auth.user;
}

export interface ConversationDeps {
  db: Db;
  hub: Hub;
  runs: Runs;
  runners: Runners;
  providers: Providers;
}

export function conversationRoutes(app: FastifyInstance, { db, hub, runs, runners, providers }: ConversationDeps): void {
  async function visible(user: User, id: string) {
    const found = await loadConversation(db, user.id, id);
    if (!found) throw new AppError("not_found");
    return found;
  }
  async function owned(user: User, id: string): Promise<ConversationRow> {
    const { row, mine } = await visible(user, id);
    if (!mine) throw new AppError("forbidden");
    return row;
  }

  async function publish(user: User, id: string): Promise<Conversation> {
    const { conversation } = await visible(user, id);
    hub.publish(user.id, { type: "conversation", conversation });
    return conversation;
  }

  async function detail(user: User, id: string): Promise<ConversationDetail> {
    const { row, conversation, mine } = await visible(user, id);
    // Quem recebe a conversa vê só o ramo atual, não as versões descartadas.
    const rows = mine
      ? (await db.query<MessageRow>("select * from messages where conversation_id = $1 order by created_at, id", [id])).rows
      : row.active_leaf_id
        ? await loadPath(db, id, row.active_leaf_id)
        : [];
    const messages = rows.map((item): Message => {
      const active = item.status === "running" ? runs.active(item.id) : null;
      return active ? { ...toMessage(item), blocks: active.blocks, seq: active.seq } : toMessage(item);
    });
    return { conversation, messages, permissions: mine ? runs.pending(id) : [] };
  }

  const insertQuestion = async (client: Queryable, conversationId: string, parentId: string | null, text: string) => {
    const clean = text.replaceAll("\0", "").toWellFormed();
    const { rows } = await client.query<{ id: string }>(
      `insert into messages (conversation_id, parent_id, role, blocks, text) values ($1, $2, 'user', $3, $4) returning id`,
      [conversationId, parentId, toJson([{ type: "text", id: "0", text: clean }]), clean],
    );
    return rows[0]!.id;
  };

  const oneRunAtATime = (error: unknown): never => {
    throw isUniqueViolation(error) ? new AppError("run_active") : error;
  };

  app.get("/api/conversations", async (request): Promise<ConversationPage> => {
    const user = appUser(request);
    const query = ConversationQuery.parse(request.query);
    const pattern = query.search ? `%${query.search.replace(/[\\%_]/g, "\\$&")}%` : null;
    const { rows } = await db.query<ConversationRow>(
      `${CONVERSATION_QUERY}
        where case $2 when 'shared'
            then exists (select 1 from conversation_shares s where s.conversation_id = c.id and s.user_id = $1)
            else c.user_id = $1 and c.archived = ($2 = 'archived') end
          and ($3::text is null or c.title ilike $3
            or (c.user_id = $1 and exists (select 1 from messages m where m.conversation_id = c.id and m.text ilike $3)))
        order by (c.user_id = $1 and c.pinned) desc, c.updated_at desc, c.id
        limit $4 offset $5`,
      [user.id, query.view, pattern, PAGE + 1, query.offset],
    );
    return {
      conversations: rows.slice(0, PAGE).map((row) => toConversation(row, user.id)),
      more: rows.length > PAGE,
    };
  });

  app.post("/api/conversations", MESSAGE_BODY, async (request, reply): Promise<ConversationDetail> => {
    const user = appUser(request);
    const body = CreateConversationBody.parse(request.body);
    const model = await providers.authorize(user, body.provider, body.model);
    const job = await transaction(db, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        "insert into conversations (user_id, provider, model, title) values ($1, $2, $3, $4) returning id",
        [user.id, body.provider, body.model, titleFrom(body.text)],
      );
      const { row } = (await loadConversation(client, user.id, rows[0]!.id))!;
      return runs.prepare(client, user, row, await insertQuestion(client, row.id, null, body.text), model);
    });
    runs.launch(job);
    await publish(user, job.conversation.id);
    reply.code(201);
    return detail(user, job.conversation.id);
  });

  app.get("/api/conversations/:id", async (request): Promise<ConversationDetail> => {
    return detail(appUser(request), IdParams.parse(request.params).id);
  });

  app.patch("/api/conversations/:id", async (request): Promise<Conversation> => {
    const user = appUser(request);
    const { id } = IdParams.parse(request.params);
    const body = UpdateConversationBody.parse(request.body);
    const row = await owned(user, id);
    if (body.model !== undefined) await providers.authorize(user, row.provider, body.model);
    if (body.activeLeafId) {
      const leaf = await db.query("select 1 from messages where id = $1 and conversation_id = $2", [body.activeLeafId, id]);
      if (!leaf.rowCount) throw new AppError("not_found");
    }
    await db.query(
      `update conversations set title = coalesce($2, title), pinned = coalesce($3, pinned),
         archived = coalesce($4, archived), active_leaf_id = coalesce($5, active_leaf_id),
         model = case when $6 then $7 else model end where id = $1`,
      [
        id,
        body.title?.replaceAll("\0", "") ?? null,
        body.pinned ?? null,
        body.archived ?? null,
        body.activeLeafId ?? null,
        body.model !== undefined,
        body.model ?? null,
      ],
    );
    return publish(user, id);
  });

  app.delete("/api/conversations/:id", async (request, reply) => {
    const user = appUser(request);
    const { id } = IdParams.parse(request.params);
    const row = await owned(user, id);
    await runs.stop(id, { wait: true });
    await db.query("delete from conversations where id = $1", [id]);
    hub.publish(user.id, { type: "conversation_deleted", id });
    const others = await db.query("select 1 from conversations where workspace_id = $1 limit 1", [row.workspace_id]);
    if (!others.rowCount) {
      // Com o container parado, a pasta sai na próxima vez que ele ligar.
      const runner = await runners.current(user.id);
      runner
        ?.request("remove", { workspace: row.workspace_id })
        .catch((error: unknown) => request.log.warn({ err: error }, "pasta da conversa não apagada"));
    }
    return reply.code(204).send();
  });

  app.post("/api/conversations/:id/messages", MESSAGE_BODY, async (request, reply): Promise<ConversationDetail> => {
    const user = appUser(request);
    const { id } = IdParams.parse(request.params);
    const body = SendMessageBody.parse(request.body);
    const row = await owned(user, id);
    const model = await providers.authorize(user, row.provider, row.model);
    const job = await transaction(db, async (client) => {
      if (body.parentId) {
        const parent = await client.query(
          "select 1 from messages where id = $1 and conversation_id = $2 and role = 'assistant' and status <> 'running'",
          [body.parentId, id],
        );
        if (!parent.rowCount) throw new AppError("not_found");
      }
      return runs.prepare(client, user, row, await insertQuestion(client, id, body.parentId, body.text), model);
    }).catch(oneRunAtATime);
    runs.launch(job);
    await publish(user, id);
    reply.code(201);
    return detail(user, id);
  });

  /** Nova resposta para a mesma pergunta; a anterior continua disponível como outra versão. */
  app.post("/api/conversations/:id/regenerate", async (request, reply): Promise<ConversationDetail> => {
    const user = appUser(request);
    const { id } = IdParams.parse(request.params);
    const { messageId } = MessageRefBody.parse(request.body);
    const row = await owned(user, id);
    const model = await providers.authorize(user, row.provider, row.model);
    const job = await transaction(db, async (client) => {
      const { rows } = await client.query<{ parent_id: string }>(
        "select parent_id from messages where id = $1 and conversation_id = $2 and role = 'assistant'",
        [messageId, id],
      );
      if (!rows[0]) throw new AppError("not_found");
      return runs.prepare(client, user, row, rows[0].parent_id, model);
    }).catch(oneRunAtATime);
    runs.launch(job);
    await publish(user, id);
    reply.code(201);
    return detail(user, id);
  });

  app.post("/api/conversations/:id/stop", async (request, reply) => {
    const { id } = IdParams.parse(request.params);
    await owned(appUser(request), id);
    await runs.stop(id);
    return reply.code(204).send();
  });

  app.post("/api/conversations/:id/permissions/:permission", async (request, reply) => {
    const { id, permission } = PermissionParams.parse(request.params);
    const { decision } = DecisionBody.parse(request.body);
    await owned(appUser(request), id);
    runs.decide(id, permission, decision);
    return reply.code(204).send();
  });

  /** Conversa nova com tudo até esta resposta. Quem recebeu a conversa de um colega usa isto para continuá-la. */
  app.post("/api/conversations/:id/branch", async (request, reply): Promise<Conversation> => {
    const user = appUser(request);
    const { id } = IdParams.parse(request.params);
    const { messageId } = MessageRefBody.parse(request.body);
    const { row, mine } = await visible(user, id);
    if (!mine) {
      await providers.authorize(user, row.provider, null);
      const shown = row.active_leaf_id ? await loadPath(db, id, row.active_leaf_id) : [];
      if (!shown.some((message) => message.id === messageId)) throw new AppError("not_found");
    }
    const created = await transaction(db, async (client) => {
      const path = await loadPath(client, id, messageId);
      const last = path.at(-1);
      if (last?.role !== "assistant") throw new AppError("not_found");
      if (last.status === "running") throw new AppError("run_active");
      const { rows } = await client.query<{ id: string }>(
        `insert into conversations (user_id, provider, model, title, workspace_id)
         values ($1, $2, $3, $4, coalesce($5, gen_random_uuid())) returning id`,
        // A pasta e a sessão do colega ficam no container dele; aqui a conversa recomeça com o texto.
        [user.id, row.provider, mine ? row.model : null, row.title, mine ? row.workspace_id : null],
      );
      const conversationId = rows[0]!.id;
      let parentId: string | null = null;
      for (const message of path) {
        const copy: { rows: { id: string }[] } = await client.query(
          `insert into messages (conversation_id, parent_id, role, blocks, text, status, error, provider_ref, provider_ref_used)
           values ($1, $2, $3, $4, $5, $6, $7, $8, true) returning id`,
          [
            conversationId,
            parentId,
            message.role,
            toJson(message.blocks),
            message.text,
            message.status,
            message.error && toJson(message.error),
            mine && message.provider_ref ? toJson(message.provider_ref) : null,
          ],
        );
        parentId = copy.rows[0]!.id;
      }
      await client.query("update conversations set active_leaf_id = $2 where id = $1", [conversationId, parentId]);
      return conversationId;
    });
    reply.code(201);
    return publish(user, created);
  });

  app.get("/api/people", async (request): Promise<Person[]> => {
    const user = appUser(request);
    requireShare(user);
    const { rows } = await db.query<Person>(
      "select id, name, email from users where active and id <> $1 order by name, email",
      [user.id],
    );
    return rows;
  });

  app.get("/api/conversations/:id/shares", async (request): Promise<string[]> => {
    const { id } = IdParams.parse(request.params);
    await owned(appUser(request), id);
    const { rows } = await db.query<{ user_id: string }>(
      "select user_id from conversation_shares where conversation_id = $1",
      [id],
    );
    return rows.map((row) => row.user_id);
  });

  app.put("/api/conversations/:id/shares", async (request, reply) => {
    const user = appUser(request);
    const { id } = IdParams.parse(request.params);
    const { userIds } = ShareBody.parse(request.body);
    // Quem perdeu a função ainda pode deixar de compartilhar.
    if (userIds.length > 0) requireShare(user);
    await owned(user, id);
    await transaction(db, async (client) => {
      await client.query("delete from conversation_shares where conversation_id = $1 and user_id <> all ($2)", [id, userIds]);
      await client.query(
        `insert into conversation_shares (conversation_id, user_id)
         select $1, u.id from users u where u.id = any ($2) and u.active and u.id <> $3 on conflict do nothing`,
        [id, userIds, user.id],
      );
      await audit(client, { action: "conversation.shared", actor: user, target: id, detail: { userIds }, ip: request.ip });
    });
    return reply.code(204).send();
  });
}
