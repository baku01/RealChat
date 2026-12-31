import { createContext, useContext, useSyncExternalStore } from "react";
import {
  applyEvent,
  type AgentErrorCode,
  type Conversation,
  type ConversationDetail,
  type ConversationQuery,
  type ErrorCode,
  type Message,
  type ProviderId,
  type ProviderStatus,
  type ServerMessage,
  type User,
} from "@lume/contracts";
import { errorCode, type Client } from "@lume/ui";
import type { Session } from "./session.ts";
import { newestLeaf } from "./tree.ts";

export type View = NonNullable<ConversationQuery["view"]>;
type Failure = ErrorCode | "network";

export interface State {
  online: boolean;
  providers: ProviderStatus[] | null;
  view: View;
  search: string;
  conversations: Conversation[] | null;
  more: boolean;
  listError: Failure | null;
  openId: string | null;
  detail: ConversationDetail | null;
  detailError: Failure | null;
  /** Conversas com uma autorização esperando resposta. */
  waiting: ReadonlySet<string>;
  /** Resultado do último login em um provider. */
  login: { provider: ProviderId; error: AgentErrorCode | null } | null;
}

const UNAUTHENTICATED = 4_401;
const MAX_RETRY_MS = 15_000;

const upsert = <T extends { id: string }>(items: readonly T[], item: T): T[] => {
  const index = items.findIndex((current) => current.id === item.id);
  return index === -1 ? [...items, item] : items.with(index, item);
};

const inOrder = (items: Conversation[]) =>
  items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

export function createStore(session: Session, client: Client, user: User, onSessionEnded: () => void) {
  let state: State = {
    online: false,
    providers: null,
    view: "active",
    search: "",
    conversations: null,
    more: false,
    listError: null,
    openId: null,
    detail: null,
    detailError: null,
    waiting: new Set(),
    login: null,
  };
  const listeners = new Set<() => void>();
  const set = (change: Partial<State>) => {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
  };

  function failed(error: unknown): Failure {
    const code = errorCode(error);
    if (code === "unauthenticated") onSessionEnded();
    return code;
  }

  // Enquanto uma cópia da conversa está a caminho, os avisos dela esperam para ser somados depois.
  let loading = 0;
  let held: ServerMessage[] = [];

  async function receive(id: string | null, load: () => Promise<ConversationDetail>): Promise<void> {
    loading++;
    try {
      const detail = await load();
      if (id !== null && state.openId !== id) return;
      const waiting = new Set(state.waiting);
      if (detail.permissions.length > 0) waiting.add(detail.conversation.id);
      else waiting.delete(detail.conversation.id);
      set({ openId: detail.conversation.id, detail, detailError: null, waiting });
      mergeConversation(detail.conversation);
    } finally {
      loading--;
      if (loading === 0) {
        const messages = held;
        held = [];
        messages.forEach(handle);
      }
    }
  }

  const reloadDetail = (id: string): Promise<void> =>
    receive(id, () => client.conversation(id)).catch((error: unknown) => {
      if (state.openId === id) set({ detailError: failed(error) });
    });

  function mergeConversation(conversation: Conversation): void {
    if (state.detail?.conversation.id === conversation.id) set({ detail: { ...state.detail, conversation } });
    if (!state.conversations) return;
    const others = state.conversations.filter((item) => item.id !== conversation.id);
    const known = others.length < state.conversations.length;
    const belongs = conversation.sharedBy
      ? state.view === "shared"
      : state.view === (conversation.archived ? "archived" : "active");
    // Com uma busca ativa, só o servidor sabe se uma conversa nova combina com ela.
    const shown = belongs && (known || !state.search);
    set({ conversations: shown ? inOrder([...others, conversation]) : others });
  }

  function updateMessages(conversationId: string, change: (messages: Message[]) => Message[]): void {
    if (state.detail?.conversation.id !== conversationId) return;
    set({ detail: { ...state.detail, messages: change(state.detail.messages) } });
  }

  function setWaiting(id: string, waits: boolean): void {
    const waiting = new Set(state.waiting);
    if (waits) waiting.add(id);
    else waiting.delete(id);
    set({ waiting });
  }

  function handle(message: ServerMessage): void {
    const detailed = message.type === "message" || message.type === "event" || message.type.startsWith("permission");
    if (loading > 0 && detailed) return void held.push(message);
    switch (message.type) {
      case "ready":
        return;
      case "conversation":
        return mergeConversation(message.conversation);
      case "conversation_deleted":
        set({
          conversations: state.conversations?.filter((item) => item.id !== message.id) ?? null,
          ...(state.openId === message.id ? { openId: null, detail: null, detailError: null } : {}),
        });
        return;
      case "message":
        return updateMessages(message.message.conversationId, (messages) => upsert(messages, message.message));
      case "event": {
        const { conversationId, messageId, seq, event } = message;
        const current = state.detail?.messages.find((item) => item.id === messageId);
        if (state.openId !== conversationId || (current && (seq <= current.seq || current.status !== "running"))) return;
        // Faltou um evento, ou a resposta começou em outra janela: pega o estado atual inteiro.
        if (!current || seq !== current.seq + 1) return void reloadDetail(conversationId);
        updateMessages(conversationId, (messages) =>
          upsert(messages, { ...current, seq, blocks: applyEvent(current.blocks, event) }),
        );
        return;
      }
      case "permission": {
        const { permission } = message;
        setWaiting(permission.conversationId, true);
        if (state.detail?.conversation.id === permission.conversationId) {
          set({ detail: { ...state.detail, permissions: upsert(state.detail.permissions, permission) } });
        }
        return;
      }
      case "permission_closed": {
        if (state.detail?.conversation.id !== message.conversationId) return setWaiting(message.conversationId, false);
        const permissions = state.detail.permissions.filter((item) => item.id !== message.id);
        set({ detail: { ...state.detail, permissions } });
        return setWaiting(message.conversationId, permissions.length > 0);
      }
      case "account":
        set({
          providers:
            state.providers?.map((item) => (item.id === message.provider ? { ...item, account: message.account } : item)) ??
            null,
        });
        return;
      case "login_finished":
        return set({ login: { provider: message.provider, error: message.error } });
    }
  }

  let listRequest = 0;
  async function loadList(offset = 0): Promise<void> {
    const request = ++listRequest;
    const { view, search } = state;
    try {
      const page = await client.conversations({ view, search, offset });
      if (request !== listRequest) return;
      const before = offset > 0 ? (state.conversations ?? []) : [];
      set({ conversations: inOrder(page.conversations.reduce(upsert, before)), more: page.more, listError: null });
    } catch (error) {
      if (request === listRequest) set({ listError: failed(error) });
    }
  }

  const loadProviders = () =>
    client.providers().then(
      (providers) => set({ providers }),
      (error: unknown) => void failed(error),
    );

  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let closed = false;

  function connect(): void {
    const current = new WebSocket(`${session.server.replace(/^http/, "ws")}/api/ws`);
    socket = current;
    current.onopen = () => current.send(JSON.stringify({ type: "auth", token: session.token }));
    current.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as ServerMessage;
      if (message.type !== "ready") return handle(message);
      attempts = 0;
      set({ online: true });
      // O que aconteceu sem conexão só o servidor sabe.
      void loadList();
      void loadProviders();
      if (state.openId) void reloadDetail(state.openId);
    };
    current.onclose = ({ code }) => {
      if (closed) return;
      set({ online: false });
      if (code === UNAUTHENTICATED) return onSessionEnded();
      retry = setTimeout(connect, Math.min(MAX_RETRY_MS, 500 * 2 ** attempts++) * (0.75 + Math.random() / 2));
    };
  }

  return {
    client,
    user,
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start() {
      closed = false;
      connect();
      return () => {
        closed = true;
        clearTimeout(retry);
        socket?.close();
      };
    },

    show(change: Partial<Pick<State, "view" | "search">>) {
      set({ ...change, conversations: null, more: false, listError: null });
      void loadList();
    },
    loadMore: () => loadList(state.conversations?.length ?? 0),
    retryList: () => loadList(),
    open(id: string | null) {
      if (id === state.openId && state.detail) return;
      set({ openId: id, detail: null, detailError: null });
      if (id) void reloadDetail(id);
    },
    retryDetail: () => (state.openId ? reloadDetail(state.openId) : Promise.resolve()),

    create: (body: Parameters<Client["createConversation"]>[0]) => receive(null, () => client.createConversation(body)),
    send: (id: string, parentId: string | null, text: string) =>
      receive(id, () => client.sendMessage(id, { parentId, text })),
    regenerate: (id: string, messageId: string) => receive(id, () => client.regenerate(id, messageId)),
    async update(id: string, change: Parameters<Client["updateConversation"]>[1]) {
      mergeConversation(await client.updateConversation(id, change));
    },
    async remove(id: string) {
      await client.deleteConversation(id);
      handle({ type: "conversation_deleted", id });
    },
    async branch(id: string, messageId: string) {
      const conversation = await client.branch(id, messageId);
      if (state.view !== "active" || state.search) this.show({ view: "active", search: "" });
      else mergeConversation(conversation);
      this.open(conversation.id);
    },
    /** Mostra outra versão de uma mensagem. A escolha também fica salva para quem é dono. */
    async selectVersion(messageId: string) {
      const { detail } = state;
      if (!detail) return;
      const activeLeafId = newestLeaf(detail.messages, messageId);
      const conversation = { ...detail.conversation, activeLeafId };
      set({ detail: { ...detail, conversation } });
      await client.updateConversation(conversation.id, { activeLeafId });
    },
    clearLogin: () => set({ login: null }),
    failed,
  };
}

export type Store = ReturnType<typeof createStore>;

export const StoreContext = createContext<Store | null>(null);

export function useStore(): { store: Store; state: State } {
  const store = useContext(StoreContext);
  if (!store) throw new Error("StoreContext ausente");
  return { store, state: useSyncExternalStore(store.subscribe, store.get) };
}
