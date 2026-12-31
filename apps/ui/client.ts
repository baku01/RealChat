import type {
  AccessKey,
  Account,
  AdminLoginBody,
  AuditPage,
  AuditQuery,
  ChangePasswordBody,
  Conversation,
  ConversationDetail,
  ConversationPage,
  ConversationQuery,
  CreateConversationBody,
  CreateKeyBody,
  CreateKeyResult,
  CreateUserBody,
  Decision,
  ErrorBody,
  ErrorCode,
  LoginBody,
  LoginMethod,
  LoginResult,
  LoginStarted,
  MeResult,
  Person,
  ProviderId,
  ProviderSettings,
  ProviderSettingsBody,
  ProviderStatus,
  SendMessageBody,
  UpdateConversationBody,
  UpdateKeyBody,
  UpdateUserBody,
  User,
} from "@lume/contracts";

export class ApiError extends Error {
  readonly code: ErrorCode | "network";

  constructor(code: ErrorCode | "network") {
    super(code);
    this.code = code;
  }
}

export const errorCode = (error: unknown): ErrorCode | "network" =>
  error instanceof ApiError ? error.code : "internal";

/** Com `token`, usa Bearer (aplicativo); sem ele, o cookie do painel. */
export function createClient(baseUrl: string, token?: string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    else if (baseUrl === "") headers["x-lume-client"] = "admin";

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        credentials: baseUrl === "" ? "same-origin" : "omit",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiError("network");
    }
    if (response.status === 204) return undefined as T;
    // Um proxy no caminho pode responder HTML em vez de JSON.
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new ApiError((payload as ErrorBody | null)?.error?.code ?? "network");
    if (payload === null) throw new ApiError("network");
    return payload as T;
  }

  const query = (values: object): string =>
    String(new URLSearchParams(Object.entries(values).filter(([, value]) => value).map(([key, value]) => [key, String(value)])));

  return {
    login: (body: LoginBody) => call<LoginResult>("POST", "/api/auth/login", body),
    adminLogin: (body: AdminLoginBody) => call<MeResult>("POST", "/api/auth/admin-login", body),
    me: () => call<MeResult>("GET", "/api/auth/me"),
    logout: () => call<void>("POST", "/api/auth/logout"),
    changePassword: (body: ChangePasswordBody) => call<MeResult>("POST", "/api/auth/password", body),

    users: () => call<User[]>("GET", "/api/admin/users"),
    createUser: (body: CreateUserBody) => call<User>("POST", "/api/admin/users", body),
    updateUser: (id: string, body: UpdateUserBody) => call<User>("PATCH", `/api/admin/users/${id}`, body),
    deleteUser: (id: string) => call<void>("DELETE", `/api/admin/users/${id}`),

    keys: () => call<AccessKey[]>("GET", "/api/admin/keys"),
    createKey: (body: CreateKeyBody) => call<CreateKeyResult>("POST", "/api/admin/keys", body),
    updateKey: (id: string, body: UpdateKeyBody) => call<AccessKey>("PATCH", `/api/admin/keys/${id}`, body),
    revokeKey: (id: string) => call<AccessKey>("POST", `/api/admin/keys/${id}/revoke`),

    audit: (filter: AuditQuery) => call<AuditPage>("GET", `/api/admin/audit?${query(filter)}`),

    providerSettings: () => call<ProviderSettings[]>("GET", "/api/admin/providers"),
    updateProvider: (id: ProviderId, body: ProviderSettingsBody) =>
      call<ProviderSettings>("PUT", `/api/admin/providers/${id}`, body),

    providers: () => call<ProviderStatus[]>("GET", "/api/providers"),
    startProviderLogin: (id: ProviderId, method: LoginMethod) =>
      call<LoginStarted>("POST", `/api/providers/${id}/login`, { method }),
    submitLoginCode: (id: ProviderId, code: string) => call<void>("POST", `/api/providers/${id}/login/code`, { code }),
    cancelProviderLogin: (id: ProviderId) => call<void>("DELETE", `/api/providers/${id}/login`),
    refreshProvider: (id: ProviderId) => call<Account>("POST", `/api/providers/${id}/refresh`),
    logoutProvider: (id: ProviderId) => call<void>("POST", `/api/providers/${id}/logout`),

    conversations: (filter: ConversationQuery) => call<ConversationPage>("GET", `/api/conversations?${query(filter)}`),
    conversation: (id: string) => call<ConversationDetail>("GET", `/api/conversations/${id}`),
    createConversation: (body: CreateConversationBody) => call<ConversationDetail>("POST", "/api/conversations", body),
    updateConversation: (id: string, body: UpdateConversationBody) =>
      call<Conversation>("PATCH", `/api/conversations/${id}`, body),
    deleteConversation: (id: string) => call<void>("DELETE", `/api/conversations/${id}`),
    sendMessage: (id: string, body: SendMessageBody) =>
      call<ConversationDetail>("POST", `/api/conversations/${id}/messages`, body),
    regenerate: (id: string, messageId: string) =>
      call<ConversationDetail>("POST", `/api/conversations/${id}/regenerate`, { messageId }),
    stop: (id: string) => call<void>("POST", `/api/conversations/${id}/stop`),
    decide: (id: string, permission: string, decision: Decision) =>
      call<void>("POST", `/api/conversations/${id}/permissions/${permission}`, { decision }),
    branch: (id: string, messageId: string) =>
      call<Conversation>("POST", `/api/conversations/${id}/branch`, { messageId }),
    people: () => call<Person[]>("GET", "/api/people"),
    shares: (id: string) => call<string[]>("GET", `/api/conversations/${id}/shares`),
    setShares: (id: string, userIds: string[]) => call<void>("PUT", `/api/conversations/${id}/shares`, { userIds }),
  };
}

export type Client = ReturnType<typeof createClient>;
