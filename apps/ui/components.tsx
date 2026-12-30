import { useEffect, useId, useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { PASSWORD_MIN, type ErrorCode, type User } from "@lume/contracts";
import { errorCode, type Client } from "./client.ts";
import { setPreferences, usePreferences, useText, type Language, type Theme } from "./i18n.ts";

export function Logo() {
  return (
    <span className="logo">
      <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
        <rect width="24" height="24" rx="6" fill="var(--accent)" />
        <path d="M7 5.5v13h10" fill="none" stroke="var(--on-accent)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="16" cy="8" r="2.5" fill="var(--on-accent)" />
      </svg>
      Lume
    </span>
  );
}

export function Field({
  label,
  hint,
  error,
  ...input
}: { label: string; hint?: string; error?: string } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  const note = error ?? hint;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} aria-invalid={error ? true : undefined} aria-describedby={note ? `${id}-note` : undefined} {...input} />
      {note && (
        <small id={`${id}-note`} className={error ? "error" : undefined}>
          {note}
        </small>
      )}
    </div>
  );
}

export function Select<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value as T)}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function Notice({ kind = "error", children }: { kind?: "error" | "success"; children: ReactNode }) {
  return (
    <p className={`notice ${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </p>
  );
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} aria-labelledby={titleId} onClose={onClose}>
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}

/** Controla envio, bloqueio do botão e mensagem de erro de um formulário. */
export function useSubmit(action: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorCode | "network" | null>(null);
  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(errorCode(caught));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, submit };
}

export function ConfirmDialog(props: {
  title: string;
  text: string;
  confirm: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { t, error: errorText } = useText();
  const { busy, error, submit } = useSubmit(props.onConfirm);
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      <form onSubmit={submit}>
        <p>{props.text}</p>
        {error && <Notice>{errorText(error)}</Notice>}
        <div className="actions">
          <button type="button" autoFocus onClick={props.onClose}>
            {t("cancel")}
          </button>
          <button className="danger" disabled={busy}>
            {props.confirm}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function PasswordForm({ client, onChanged }: { client: Client; onChanged: (user: User) => void }) {
  const { t, error: errorText } = useText();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [done, setDone] = useState(false);
  const mismatch = repeat !== "" && next !== repeat;
  const { busy, error, submit } = useSubmit(async () => {
    setDone(false);
    const { user } = await client.changePassword({ current, next });
    setCurrent("");
    setNext("");
    setRepeat("");
    setDone(true);
    onChanged(user);
  });
  return (
    <form onSubmit={submit}>
      <Field label={t("currentPassword")} type="password" autoComplete="current-password" required value={current} onChange={(event) => setCurrent(event.target.value)} />
      <Field label={t("newPassword")} hint={t("passwordHint")} type="password" autoComplete="new-password" required minLength={PASSWORD_MIN} value={next} onChange={(event) => setNext(event.target.value)} />
      <Field label={t("repeatPassword")} {...(mismatch ? { error: t("passwordMismatch") } : {})} type="password" autoComplete="new-password" required value={repeat} onChange={(event) => setRepeat(event.target.value)} />
      {error && <Notice>{errorText(error)}</Notice>}
      {done && <Notice kind="success">{t("passwordChanged")}</Notice>}
      <div className="actions">
        <button className="primary" disabled={busy || next !== repeat}>
          {t("changePassword")}
        </button>
      </div>
    </form>
  );
}

export function MustChangePassword({ client, onChanged }: { client: Client; onChanged: (user: User) => void }) {
  const { t } = useText();
  return (
    <main className="gate">
      <Logo />
      <h1>{t("mustChangeTitle")}</h1>
      <p>{t("mustChangeText")}</p>
      <PasswordForm client={client} onChanged={onChanged} />
    </main>
  );
}

export function PreferencesFields() {
  const { t } = useText();
  const { language, theme } = usePreferences();
  return (
    <div className="row">
      <Select<Theme>
        label={t("theme")}
        value={theme}
        onChange={(value) => setPreferences({ theme: value })}
        options={[
          { value: "system", label: t("themeSystem") },
          { value: "light", label: t("themeLight") },
          { value: "dark", label: t("themeDark") },
        ]}
      />
      <Select<Language>
        label={t("language")}
        value={language}
        onChange={(value) => setPreferences({ language: value })}
        options={[
          { value: "pt", label: "Português" },
          { value: "en", label: "English" },
        ]}
      />
    </div>
  );
}
