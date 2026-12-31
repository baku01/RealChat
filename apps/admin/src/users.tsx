import { useState } from "react";
import { Feature, PASSWORD_MIN, PROVIDER_NAMES, type Role, type User } from "@lume/contracts";
import { ConfirmDialog, Dialog, Field, Notice, Select, useSubmit, useText } from "@lume/ui";
import { client, useLoad } from "./client.ts";

function UserDialog({ user, self, onClose, onSaved }: { user: User | null; self: boolean; onClose: () => void; onSaved: () => Promise<void> }) {
  const { t, error: errorText } = useText();
  const [name, setName] = useState(user?.name ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [role, setRole] = useState<Role>(user?.role ?? "user");
  const [password, setPassword] = useState("");
  const [features, setFeatures] = useState<Feature[]>(user?.features ?? []);
  const [cpus, setCpus] = useState(user?.cpus?.toString() ?? "");
  const [memoryMb, setMemoryMb] = useState(user?.memoryMb?.toString() ?? "");
  const { busy, error, submit } = useSubmit(async () => {
    if (user) {
      const limits = { cpus: cpus ? Number(cpus) : null, memoryMb: memoryMb ? Number(memoryMb) : null };
      await client.updateUser(user.id, { name, email, role, features, ...limits, ...(password ? { password } : {}) });
    } else await client.createUser({ name, email, role, password });
    await onSaved();
    onClose();
  });
  return (
    <Dialog title={t(user ? "editUser" : "newUser")} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label={t("name")} required maxLength={120} autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} />
        <Field label={t("email")} type="email" required autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} />
        {/* A própria função e a própria senha não mudam por aqui. */}
        {!self && (
          <>
            <Select<Role>
              label={t("role")}
              value={role}
              onChange={setRole}
              options={[
                { value: "user", label: t("roleUser") },
                { value: "admin", label: t("roleAdmin") },
              ]}
            />
            <Field
              label={t(user ? "resetPassword" : "initialPassword")}
              hint={t(user ? "resetPasswordHint" : "initialPasswordHint")}
              type="password"
              autoComplete="new-password"
              required={!user}
              minLength={PASSWORD_MIN}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </>
        )}
        {user && (
          <>
            <fieldset>
              <legend>{t("features")}</legend>
              {Feature.options.map((feature) => (
                <label key={feature} className="check">
                  <input
                    type="checkbox"
                    checked={features.includes(feature)}
                    onChange={({ target }) =>
                      setFeatures(target.checked ? [...features, feature] : features.filter((item) => item !== feature))
                    }
                  />
                  {feature === "share" ? t("featureShare") : PROVIDER_NAMES[feature]}
                </label>
              ))}
            </fieldset>
            <div className="row">
              <Field label={t("cpus")} hint={t("serverDefault")} type="number" min={0.25} max={64} step={0.25} value={cpus} onChange={(event) => setCpus(event.target.value)} />
              <Field label={t("memoryMb")} hint={t("serverDefault")} type="number" min={512} max={262144} step={1} value={memoryMb} onChange={(event) => setMemoryMb(event.target.value)} />
            </div>
          </>
        )}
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

function ToggleButton({ user, onDone }: { user: User; onDone: () => Promise<void> }) {
  const { t, error: errorText } = useText();
  const { busy, error, submit } = useSubmit(async () => {
    await client.updateUser(user.id, { active: !user.active });
    await onDone();
  });
  return (
    <>
      <button className="link" disabled={busy} onClick={() => submit()}>
        {t(user.active ? "disable" : "enable")}
      </button>
      {error && <Notice>{errorText(error)}</Notice>}
    </>
  );
}

export function UsersView({ self }: { self: User }) {
  const { t, date, error: errorText } = useText();
  const { data: users, error, reload } = useLoad(client.users);
  const [editing, setEditing] = useState<User | "new" | null>(null);
  const [deleting, setDeleting] = useState<User | null>(null);
  return (
    <section>
      <div className="title">
        <h1>{t("users")}</h1>
        <button className="primary" onClick={() => setEditing("new")}>
          {t("newUser")}
        </button>
      </div>
      {error && <Notice>{errorText(error)}</Notice>}
      {!users && !error && <p>{t("loading")}</p>}
      {users && (
        <div className="table">
          <table>
            <thead>
              <tr>
                <th>{t("name")}</th>
                <th>{t("role")}</th>
                <th>{t("status")}</th>
                <th>{t("lastLogin")}</th>
                <th aria-label={t("action")} />
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <tr key={user.id}>
                  <td>
                    {user.name} {user.id === self.id && <span className="muted">({t("you")})</span>}
                    <div className="muted">{user.email}</div>
                  </td>
                  <td>{t(user.role === "admin" ? "roleAdmin" : "roleUser")}</td>
                  <td>
                    <span className={user.active ? "tag on" : "tag"}>{t(user.active ? "active" : "inactive")}</span>
                  </td>
                  <td>{date(user.lastLoginAt)}</td>
                  <td className="row-actions">
                    <button className="link" onClick={() => setEditing(user)}>
                      {t("edit")}
                    </button>
                    {user.id !== self.id && (
                      <>
                        <ToggleButton user={user} onDone={reload} />
                        <button className="link danger" onClick={() => setDeleting(user)}>
                          {t("delete")}
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <UserDialog
          user={editing === "new" ? null : editing}
          self={editing !== "new" && editing.id === self.id}
          onClose={() => setEditing(null)}
          onSaved={reload}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={t("deleteUserTitle")}
          text={`${deleting.name} (${deleting.email}). ${t("deleteUserText")}`}
          confirm={t("delete")}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await client.deleteUser(deleting.id);
            await reload();
            setDeleting(null);
          }}
        />
      )}
    </section>
  );
}
