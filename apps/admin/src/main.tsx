import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { User } from "@lume/contracts";
import {
  errorCode,
  Field,
  Logo,
  MustChangePassword,
  Notice,
  PasswordForm,
  PreferencesFields,
  useSubmit,
  useText,
  type MessageKey,
} from "@lume/ui";
import "@lume/ui/styles.css";
import "./admin.css";
import { AuditView } from "./audit.tsx";
import { client } from "./client.ts";
import { KeysView } from "./keys.tsx";
import { ProvidersView } from "./providers.tsx";
import { UsersView } from "./users.tsx";

function Login({ onLogin }: { onLogin: (user: User) => void }) {
  const { t, error: errorText } = useText();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, submit } = useSubmit(async () => onLogin((await client.adminLogin({ email, password })).user));
  return (
    <main className="gate">
      <Logo />
      <h1>{t("adminTitle")}</h1>
      <form onSubmit={submit}>
        <Field label={t("email")} type="email" autoComplete="username" required autoFocus value={email} onChange={(event) => setEmail(event.target.value)} />
        <Field label={t("password")} type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
        {error && <Notice>{errorText(error)}</Notice>}
        <button className="primary" disabled={busy}>
          {t("signIn")}
        </button>
      </form>
      <PreferencesFields />
    </main>
  );
}

function AccountView({ onChanged }: { onChanged: (user: User) => void }) {
  const { t } = useText();
  return (
    <section className="narrow">
      <h1>{t("account")}</h1>
      <PreferencesFields />
      <h2>{t("changePassword")}</h2>
      <PasswordForm client={client} onChanged={onChanged} />
    </section>
  );
}

const VIEWS = ["users", "keys", "providers", "audit", "account"] as const satisfies readonly MessageKey[];
type View = (typeof VIEWS)[number];

const viewFromHash = (): View => VIEWS.find((view) => location.hash === `#${view}`) ?? "users";

function Panel({ user, onUser }: { user: User; onUser: (user: User | null) => void }) {
  const { t, error: errorText } = useText();
  const [view, setView] = useState(viewFromHash);
  const signOut = useSubmit(async () => {
    await client.logout();
    onUser(null);
  });
  useEffect(() => {
    const update = () => setView(viewFromHash());
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  return (
    <div className="panel">
      <header>
        <Logo />
        <nav aria-label={t("adminTitle")}>
          {VIEWS.map((name) => (
            <a key={name} href={`#${name}`} aria-current={name === view ? "page" : undefined}>
              {t(name)}
            </a>
          ))}
        </nav>
        <span className="muted who">{user.email}</span>
        <button onClick={() => signOut.submit()} disabled={signOut.busy}>
          {t("signOut")}
        </button>
      </header>
      <main>
        {signOut.error && <Notice>{errorText(signOut.error)}</Notice>}
        {view === "users" && <UsersView self={user} />}
        {view === "keys" && <KeysView />}
        {view === "providers" && <ProvidersView />}
        {view === "audit" && <AuditView />}
        {view === "account" && <AccountView onChanged={onUser} />}
      </main>
    </div>
  );
}

function App() {
  const { t, error: errorText } = useText();
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [failure, setFailure] = useState<ReturnType<typeof errorCode> | null>(null);

  async function check() {
    setFailure(null);
    try {
      setUser((await client.me()).user);
    } catch (error) {
      const code = errorCode(error);
      if (code === "unauthenticated") setUser(null);
      else setFailure(code);
    }
  }
  useEffect(() => {
    void check();
    const ended = () => setUser(null);
    addEventListener("lume:session-ended", ended);
    return () => removeEventListener("lume:session-ended", ended);
  }, []);

  if (failure) {
    return (
      <main className="gate">
        <Logo />
        <Notice>{errorText(failure)}</Notice>
        <button onClick={check}>{t("retry")}</button>
      </main>
    );
  }
  if (user === undefined) return <main className="gate">{t("loading")}</main>;
  if (user === null) return <Login onLogin={setUser} />;
  if (user.mustChangePassword) return <MustChangePassword client={client} onChanged={setUser} />;
  return <Panel user={user} onUser={setUser} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

