// Tipos e validações compartilhados entre a API, o painel e o aplicativo.
import { z } from "zod";
import type { ProviderId } from "./agent.ts";

export * from "./agent.ts";
export * from "./conversations.ts";

export const PASSWORD_MIN = 12;

export const Email = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const NewPassword = z.string().min(PASSWORD_MIN).max(256);
export const Role = z.enum(["admin", "user"]);
export type Role = z.infer<typeof Role>;

/** Funções que o administrador libera para cada usuário. */
export const Feature = z.enum(["claude", "codex", "share"] satisfies (ProviderId | "share")[]);
export type Feature = z.infer<typeof Feature>;

/** Limites do container; `null` usa o padrão do servidor. */
const Cpus = z.number().min(0.25).max(64).nullable();
const MemoryMb = z.number().int().min(512).max(262_144).nullable();

export const LoginBody = z.object({
  email: Email,
  password: z.string().min(1).max(256),
  accessKey: z.string().trim().min(1).max(200),
});
export type LoginBody = z.input<typeof LoginBody>;

export const AdminLoginBody = LoginBody.omit({ accessKey: true });
export type AdminLoginBody = z.input<typeof AdminLoginBody>;

export const ChangePasswordBody = z.object({
  current: z.string().min(1).max(256),
  next: NewPassword,
});
export type ChangePasswordBody = z.input<typeof ChangePasswordBody>;

export const CreateUserBody = z.object({
  email: Email,
  name: z.string().trim().min(1).max(120),
  role: Role,
  password: NewPassword,
});
export type CreateUserBody = z.input<typeof CreateUserBody>;

export const UpdateUserBody = z
  .object({
    email: Email,
    name: z.string().trim().min(1).max(120),
    role: Role,
    active: z.boolean(),
    password: NewPassword,
    features: z.array(Feature).transform((list) => [...new Set(list)]),
    cpus: Cpus,
    memoryMb: MemoryMb,
  })
  .partial()
  .refine((body) => Object.values(body).some((value) => value !== undefined), "empty");
export type UpdateUserBody = z.input<typeof UpdateUserBody>;

const FutureDate = z.iso
  .datetime({ offset: true })
  .refine((value) => Date.parse(value) > Date.now(), "past");

export const CreateKeyBody = z.object({
  label: z.string().trim().min(1).max(120),
  userId: z.uuid().nullable(),
  expiresAt: FutureDate.nullable(),
});
export type CreateKeyBody = z.input<typeof CreateKeyBody>;

export const UpdateKeyBody = z.object({ expiresAt: FutureDate.nullable() });
export type UpdateKeyBody = z.input<typeof UpdateKeyBody>;

export const IdParams = z.object({ id: z.uuid() });

export const AuditQuery = z.object({
  before: z.string().regex(/^\d{1,18}$/).optional(),
  action: z.string().max(60).optional(),
});
export type AuditQuery = z.input<typeof AuditQuery>;

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  active: boolean;
  mustChangePassword: boolean;
  features: Feature[];
  cpus: number | null;
  memoryMb: number | null;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AccessKey {
  id: string;
  label: string;
  /** Primeiros caracteres, só para reconhecer a chave na lista. */
  prefix: string;
  userId: string | null;
  userEmail: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface AuditEntry {
  id: string;
  at: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  target: string | null;
  detail: Record<string, unknown>;
  ip: string | null;
}

export interface LoginResult {
  token: string;
  user: User;
}
export interface MeResult {
  user: User;
}
/** `secret` só existe nesta resposta; o servidor guarda apenas o hash. */
export interface CreateKeyResult {
  key: AccessKey;
  secret: string;
}
export interface AuditPage {
  entries: AuditEntry[];
  next: string | null;
}

export type ErrorCode =
  | "invalid_request"
  | "invalid_credentials"
  | "wrong_password"
  | "same_password"
  | "unauthenticated"
  | "forbidden"
  | "password_change_required"
  | "rate_limited"
  | "email_in_use"
  | "last_admin"
  | "own_account"
  | "key_revoked"
  | "not_found"
  | "feature_disabled"
  | "provider_disabled"
  | "provider_not_connected"
  | "model_not_allowed"
  | "login_failed"
  | "login_not_started"
  | "invalid_code"
  | "device_code_disabled"
  | "run_active"
  | "too_many_runs"
  | "agent_unavailable"
  | "internal";

export interface ErrorBody {
  error: { code: ErrorCode; fields?: string[] };
}
