// Leitura das conversas no banco e conversão para os tipos do app.
import type { Block, Conversation, Message, MessageStatus, ProviderId } from "@lume/contracts";
import type { Queryable } from "./db.ts";

/** O PostgreSQL recusa em JSON o caractere nulo e pares substitutos incompletos, que podem vir da saída de um comando. */
export const toJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "string" ? item.replaceAll("\0", "").toWellFormed() : item,
  );

export interface ConversationRow {
  id: string;
  user_id: string;
  provider: ProviderId;
  model: string | null;
  title: string;
  pinned: boolean;
  archived: boolean;
  workspace_id: string;
  active_leaf_id: string | null;
  created_at: Date;
  updated_at: Date;
  running: boolean;
  owner_name: string;
}

export const CONVERSATION_QUERY = `select c.*, o.name as owner_name,
  exists (select 1 from messages r where r.conversation_id = c.id and r.status = 'running') as running
  from conversations c join users o on o.id = c.user_id`;

export const toConversation = (row: ConversationRow, viewerId: string): Conversation => {
  const mine = row.user_id === viewerId;
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    title: row.title,
    // Fixar e arquivar são organização de quem é dono.
    pinned: mine && row.pinned,
    archived: mine && row.archived,
    activeLeafId: row.active_leaf_id,
    running: row.running,
    sharedBy: mine ? null : row.owner_name,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
};

/** Conversa que este usuário pode ver: a própria ou uma compartilhada com ele. */
export async function loadConversation(
  db: Queryable,
  viewerId: string,
  id: string,
): Promise<{ row: ConversationRow; conversation: Conversation; mine: boolean } | null> {
  const { rows } = await db.query<ConversationRow>(
    `${CONVERSATION_QUERY} where c.id = $1 and (c.user_id = $2
       or exists (select 1 from conversation_shares s where s.conversation_id = c.id and s.user_id = $2))`,
    [id, viewerId],
  );
  const row = rows[0];
  return row ? { row, conversation: toConversation(row, viewerId), mine: row.user_id === viewerId } : null;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  role: Message["role"];
  blocks: Block[];
  text: string;
  status: MessageStatus;
  error: Message["error"];
  provider_ref: unknown;
  provider_ref_used: boolean;
  created_at: Date;
}

export const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  conversationId: row.conversation_id,
  parentId: row.parent_id,
  role: row.role,
  blocks: row.blocks,
  status: row.status,
  error: row.error,
  createdAt: row.created_at.toISOString(),
  seq: 0,
});

export async function loadMessage(db: Queryable, id: string): Promise<Message | null> {
  const { rows } = await db.query<MessageRow>("select * from messages where id = $1", [id]);
  return rows[0] ? toMessage(rows[0]) : null;
}

/** Da primeira mensagem até esta, seguindo os ramos. */
export async function loadPath(db: Queryable, conversationId: string, messageId: string): Promise<MessageRow[]> {
  const { rows } = await db.query<MessageRow>(
    `with recursive path as (
       select m.*, 0 as depth from messages m where m.id = $1 and m.conversation_id = $2
       union all
       select m.*, path.depth + 1 from messages m join path on m.id = path.parent_id
     ) select * from path order by depth desc`,
    [messageId, conversationId],
  );
  return rows;
}
