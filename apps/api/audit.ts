import type { Queryable } from "./db.ts";

export interface AuditEvent {
  action: string;
  actor?: { id: string; email: string } | null;
  /** Usado quando não há usuário identificado, como em um login recusado. */
  actorEmail?: string;
  target?: string | null;
  detail?: Record<string, unknown>;
  ip?: string | null;
}

/** Nunca coloque senhas, tokens ou chaves em `detail`. */
export async function audit(db: Queryable, event: AuditEvent): Promise<void> {
  await db.query(
    "insert into audit_log (actor_id, actor_email, action, target, detail, ip) values ($1, $2, $3, $4, $5, $6)",
    [
      event.actor?.id ?? null,
      event.actor?.email ?? event.actorEmail ?? null,
      event.action,
      event.target ?? null,
      JSON.stringify(event.detail ?? {}),
      event.ip ?? null,
    ],
  );
}
