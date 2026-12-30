import { useCallback, useState } from "react";
import type { AccessKey, User } from "@lume/contracts";
import { ConfirmDialog, Dialog, Field, Notice, Select, useSubmit, useText } from "@lume/ui";
import { client, useLoad } from "./client.ts";

/** `datetime-local` trabalha no fuso do navegador; a API recebe sempre UTC. */
const toIso = (local: string): string | null => (local ? new Date(local).toISOString() : null);

function toLocal(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function NewKeyDialog({ users, onClose, onCreated }: { users: User[]; onClose: () => void; onCreated: () => Promise<void> }) {
  const { t, error: errorText } = useText();
  const [label, setLabel] = useState("");
  const [userId, setUserId] = useState("");
  const [expires, setExpires] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    const created = await client.createKey({ label, userId: userId || null, expiresAt: toIso(expires) });
    setSecret(created.secret);
    await onCreated();
  });

  if (secret) {
    return (
      <Dialog title={t("keyCreatedTitle")} onClose={onClose}>
        <form method="dialog">
          <p>{t("keyCreatedText")}</p>
          <code className="secret">{secret}</code>
          <div className="actions">
            <button type="button" onClick={() => navigator.clipboard.writeText(secret).then(() => setCopied(true))}>
              {t(copied ? "copied" : "copy")}
            </button>
            <button className="primary">{t("close")}</button>
          </div>
        </form>
      </Dialog>
    );
  }
  return (
    <Dialog title={t("newKey")} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label={t("label")} hint={t("labelHint")} required maxLength={120} value={label} onChange={(event) => setLabel(event.target.value)} />
        <Select
          label={t("keyOwner")}
          value={userId}
          onChange={setUserId}
          options={[
            { value: "", label: t("anyUser") },
            ...users.map((user) => ({ value: user.id, label: `${user.name} (${user.email})` })),
          ]}
        />
        <Field label={t("expires")} hint={t("expiresHint")} type="datetime-local" value={expires} onChange={(event) => setExpires(event.target.value)} />
        {error && <Notice>{errorText(error)}</Notice>}
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t("cancel")}
          </button>
          <button className="primary" disabled={busy}>
            {t("newKey")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ExpiryDialog({ accessKey, onClose, onSaved }: { accessKey: AccessKey; onClose: () => void; onSaved: () => Promise<void> }) {
  const { t, error: errorText } = useText();
  const [expires, setExpires] = useState(toLocal(accessKey.expiresAt));
  const { busy, error, submit } = useSubmit(async () => {
    await client.updateKey(accessKey.id, { expiresAt: toIso(expires) });
    await onSaved();
    onClose();
  });
  return (
    <Dialog title={t("editExpiry")} onClose={onClose}>
      <form onSubmit={submit}>
        <p>{accessKey.label}</p>
        <Field label={t("expires")} hint={t("expiresHint")} type="datetime-local" value={expires} onChange={(event) => setExpires(event.target.value)} />
        {error && <Notice>{errorText(error)}</Notice>}
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t("cancel")}
          </button>
          <button className="primary" disabled={busy}>
            {t("save")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const statusOf = (key: AccessKey) =>
  key.revokedAt ? "keyRevoked" : key.expiresAt && Date.parse(key.expiresAt) <= Date.now() ? "keyExpired" : "keyValid";

export function KeysView() {
  const { t, date, error: errorText } = useText();
  const load = useCallback(async () => {
    const [keys, users] = await Promise.all([client.keys(), client.users()]);
    return { keys, users };
  }, []);
  const { data, error, reload } = useLoad(load);
  const [creating, setCreating] = useState(false);
  const [expiring, setExpiring] = useState<AccessKey | null>(null);
  const [revoking, setRevoking] = useState<AccessKey | null>(null);
  return (
    <section>
      <div className="title">
        <h1>{t("keys")}</h1>
        <button className="primary" disabled={!data} onClick={() => setCreating(true)}>
          {t("newKey")}
        </button>
      </div>
      {error && <Notice>{errorText(error)}</Notice>}
      {!data && !error && <p>{t("loading")}</p>}
      {data?.keys.length === 0 && <p className="muted">{t("noKeys")}</p>}
      {data && data.keys.length > 0 && (
        <div className="table">
          <table>
            <thead>
              <tr>
                <th>{t("label")}</th>
                <th>{t("key")}</th>
                <th>{t("keyOwner")}</th>
                <th>{t("status")}</th>
                <th>{t("expires")}</th>
                <th>{t("lastUsed")}</th>
                <th aria-label={t("action")} />
              </tr>
            </thead>
            <tbody>
              {data.keys.map((key) => {
                const status = statusOf(key);
                return (
                  <tr key={key.id}>
                    <td>{key.label}</td>
                    <td>
                      <code>{key.prefix}…</code>
                    </td>
                    <td>{key.userEmail ?? t("anyUser")}</td>
                    <td>
                      <span className={status === "keyValid" ? "tag on" : "tag"}>{t(status)}</span>
                    </td>
                    <td>{key.expiresAt ? date(key.expiresAt) : t("noExpiry")}</td>
                    <td>{date(key.lastUsedAt)}</td>
                    <td className="row-actions">
                      {status !== "keyRevoked" && (
                        <>
                          <button className="link" onClick={() => setExpiring(key)}>
                            {t("editExpiry")}
                          </button>
                          <button className="link danger" onClick={() => setRevoking(key)}>
                            {t("revoke")}
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {creating && data && <NewKeyDialog users={data.users} onClose={() => setCreating(false)} onCreated={reload} />}
      {expiring && <ExpiryDialog accessKey={expiring} onClose={() => setExpiring(null)} onSaved={reload} />}
      {revoking && (
        <ConfirmDialog
          title={t("revokeTitle")}
          text={`${revoking.label}. ${t("revokeText")}`}
          confirm={t("revoke")}
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await client.revokeKey(revoking.id);
            await reload();
            setRevoking(null);
          }}
        />
      )}
    </section>
  );
}
