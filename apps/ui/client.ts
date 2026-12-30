import type {
  AccessKey,
  AdminLoginBody,
  AuditPage,
  AuditQuery,
  ChangePasswordBody,
  CreateKeyBody,
  CreateKeyResult,
  CreateUserBody,
  ErrorBody,
  ErrorCode,
  LoginBody,
  LoginResult,
  MeResult,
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

    audit: (query: AuditQuery) => {
      const defined = Object.entries(query).filter(([, value]) => value) as [string, string][];
      return call<AuditPage>("GET", `/api/admin/audit?${new URLSearchParams(defined)}`);
    },
  };
}

export type Client = ReturnType<typeof createClient>;
