import { z } from "zod";
import {
  Decision,
  LoginMethod,
  ProviderId,
  type Account,
  type AgentErrorCode,
  type Block,
  type PermissionRequest,
  type TurnEvent,
} from "./agent.ts";

export const MAX_MESSAGE = 200_000;
const MessageText = z.string().max(MAX_MESSAGE).refine((text) => text.trim() !== "", "empty");
/** Vai para a linha de comando dos CLIs, então não pode começar como uma opção. */
export const ModelName = z.string().regex(/^[A-Za-z0-9][\w.:/[\]-]{0,99}$/);

export const CreateConversationBody = z.object({
  provider: ProviderId,
  /** `null` usa o modelo padrão definido pelo administrador. */
  model: ModelName.nullable(),
  text: MessageText,
});
export type CreateConversationBody = z.input<typeof CreateConversationBody>;

/** Uma edição é uma mensagem nova com o mesmo `parentId` da original. */
export const SendMessageBody = z.object({ parentId: z.uuid().nullable(), text: MessageText });
export type SendMessageBody = z.input<typeof SendMessageBody>;

export const UpdateConversationBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    pinned: z.boolean(),
    archived: z.boolean(),
    model: ModelName.nullable(),
    activeLeafId: z.uuid(),
  })
  .partial()
  .refine((body) => Object.values(body).some((value) => value !== undefined), "empty");
export type UpdateConversationBody = z.input<typeof UpdateConversationBody>;

export const MessageRefBody = z.object({ messageId: z.uuid() });
export const DecisionBody = z.object({ decision: Decision });
export const ShareBody = z.object({ userIds: z.array(z.uuid()).max(500) });
export const PermissionParams = z.object({ id: z.uuid(), permission: z.uuid() });

export const ConversationQuery = z.object({
  view: z.enum(["active", "archived", "shared"]).default("active"),
  search: z.string().trim().max(200).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type ConversationQuery = z.input<typeof ConversationQuery>;

export interface Conversation {
  id: string;
  provider: ProviderId;
  model: string | null;
  title: string;
  pinned: boolean;
  archived: boolean;
  activeLeafId: string | null;
  running: boolean;
  /** Dono, quando um colega compartilhou esta conversa com você; ela é só para leitura. */
  sharedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationPage {
  conversations: Conversation[];
  more: boolean;
}

export type MessageStatus = "running" | "completed" | "stopped" | "failed";

export interface Message {
  id: string;
  conversationId: string;
  parentId: string | null;
  role: "user" | "assistant";
  blocks: Block[];
  status: MessageStatus;
  error: { code: AgentErrorCode; message: string } | null;
  createdAt: string;
  /** Quantos eventos já estão em `blocks`; os seguintes chegam pelo WebSocket. */
  seq: number;
}

export interface PendingPermission {
  id: string;
  conversationId: string;
  messageId: string;
  request: PermissionRequest;
}

/** As mensagens formam uma árvore: cada edição ou nova resposta é um ramo do mesmo `parentId`. */
export interface ConversationDetail {
  conversation: Conversation;
  messages: Message[];
  permissions: PendingPermission[];
}

export interface Person {
  id: string;
  name: string;
  email: string;
}

export interface ProviderStatus {
  id: ProviderId;
  models: string[];
  defaultModel: string | null;
  account: Account;
}

export const ProviderParams = z.object({ provider: ProviderId });
export const StartLoginBody = z.object({ method: LoginMethod });
export const LoginCodeBody = z.object({ code: z.string().trim().min(1).max(4_096).regex(/^\S+$/) });

export const ProviderSettingsBody = z
  .object({
    enabled: z.boolean(),
    models: z.array(ModelName).max(50).transform((list) => [...new Set(list)]),
    /** `null` deixa o próprio CLI escolher. */
    defaultModel: ModelName.nullable(),
  })
  .refine((body) => body.defaultModel === null || body.models.includes(body.defaultModel), {
    path: ["defaultModel"],
  });
export type ProviderSettingsBody = z.input<typeof ProviderSettingsBody>;

export interface ProviderSettings {
  id: ProviderId;
  enabled: boolean;
  models: string[];
  defaultModel: string | null;
}

/** Primeira mensagem do WebSocket. O token não vai no endereço porque endereços acabam em registros. */
export const SocketAuth = z.object({ type: z.literal("auth"), token: z.string().min(1).max(200) });

export type ServerMessage =
  | { type: "ready" }
  | { type: "conversation"; conversation: Conversation }
  | { type: "conversation_deleted"; id: string }
  /** Mensagem nova ou finalizada; substitui a que tiver o mesmo id. */
  | { type: "message"; message: Message }
  | { type: "event"; conversationId: string; messageId: string; seq: number; event: TurnEvent }
  | { type: "permission"; permission: PendingPermission }
  | { type: "permission_closed"; conversationId: string; id: string }
  | { type: "account"; provider: ProviderId; account: Account }
  | { type: "login_finished"; provider: ProviderId; error: AgentErrorCode | null };
