import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ErrorCode, User } from "@lume/contracts";
import {
  createClient,
  errorCode,
  Field,
  Logo,
  MustChangePassword,
  Notice,
  PreferencesFields,
  useSubmit,
  useText,
} from "@lume/ui";
import "@lume/ui/styles.css";
import "./desktop.css";
import { clearSession, loadSession, normalizeServer, saveSession, type Session } from "./session.ts";
import { Workspace } from "./workspace.tsx";

const SERVER_STORAGE = "lume.server";

type State =
  | { step: "checking" }
  | { step: "offline"; session: Session; error: ErrorCode | "network" }
  | { step: "login"; notice?: "sessionEnded" }
  | { step: "ready"; session: Session; user: User; stored: boolean };

function Login({ notice, onLogin }: { notice: string | null; onLogin: (session: Session, user: User) => Promise<void> }) {
  const { t, error: errorText } = useText();
  const [server, setServer] = useState(() => localStorage.getItem(SERVER_STORAGE) ?? "");
  const [accessKey, setAccessKey] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [invalidServer, setInvalidServer] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    const origin = normalizeServer(server);
    setInvalidServer(origin === null);
    if (!origin) return;
    const { token, user } = await createClient(origin).login({ email, password, accessKey });
    localStorage.setItem(SERVER_STORAGE, origin);
    await onLogin({ server: origin, token }, user);
  });
  return (
    <main className="gate">
      <Logo />
      <h1>{t("connectTitle")}</h1>
      <p>{t("connectText")}</p>
      {notice && !error && <Notice>{notice}</Notice>}
      <form onSubmit={submit}>
        <Field label={t("server")} hint={t("serverHint")} {...(invalidServer ? { error: t("serverInvalid") } : {})} required autoFocus spellCheck={false} autoCapitalize="none" autoComplete="url" value={server} onChange={(event) => setServer(event.target.value)} />
        <Field label={t("accessKey")} type="password" required autoComplete="off" value={accessKey} onChange={(event) => setAccessKey(event.target.value)} />
        <Field label={t("email")} type="email" required autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} />
        <Field label={t("password")} type="password" required autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
        {error && <Notice>{errorText(error)}</Notice>}
        <button className="primary" disabled={busy}>
          {t("signIn")}
        </button>
      </form>
      <PreferencesFields />
    </main>
  );
}

function SignedIn({ session, user, stored, onUser, onSignOut, onSessionEnded }: { session: Session; user: User; stored: boolean; onUser: (user: User) => void; onSignOut: () => Promise<void>; onSessionEnded: () => void }) {
  const client = useMemo(() => createClient(session.server, session.token), [session]);
  const signOut = async () => {
    await client.logout().catch((error: unknown) => {
      // Sessão já encerrada no servidor: basta esquecer a cópia local.
      if (errorCode(error) !== "unauthenticated") throw error;
    });
    await onSignOut();
  };
  if (user.mustChangePassword) return <MustChangePassword client={client} onChanged={onUser} />;
  return (
    <Workspace
      session={session}
      client={client}
      user={user}
      stored={stored}
      onUser={onUser}
      onSignOut={signOut}
      onSessionEnded={onSessionEnded}
    />
  );
}

function App() {
  const { t, error: errorText } = useText();
  const [state, setState] = useState<State>({ step: "checking" });

  async function check(session: Session) {
    setState({ step: "checking" });
    try {
      const { user } = await createClient(session.server, session.token).me();
      setState({ step: "ready", session, user, stored: true });
    } catch (error) {
      const code = errorCode(error);
      if (code !== "unauthenticated") return setState({ step: "offline", session, error: code });
      await clearSession().catch(() => undefined);
      setState({ step: "login", notice: "sessionEnded" });
    }
  }

  useEffect(() => {
    loadSession().then(
      (session) => (session ? check(session) : setState({ step: "login" })),
      () => setState({ step: "login" }),
    );
  }, []);

  switch (state.step) {
    case "checking":
      return <main className="gate">{t("checkingSession")}</main>;
    case "offline":
      return (
        <main className="gate">
          <Logo />
          <Notice>{errorText(state.error)}</Notice>
          <button className="primary" onClick={() => check(state.session)}>
            {t("retry")}
          </button>
          <button onClick={() => setState({ step: "login" })}>{t("signIn")}</button>
        </main>
      );
    case "login":
      return (
        <Login
          notice={state.notice ? t(state.notice) : null}
          onLogin={async (session, user) => {
            const stored = await saveSession(session).then(
              () => true,
              () => false,
            );
            setState({ step: "ready", session, user, stored });
          }}
        />
      );
    case "ready":
      return (
        <SignedIn
          session={state.session}
          user={state.user}
          stored={state.stored}
          onUser={(user) => setState({ ...state, user })}
          onSignOut={async () => {
            await clearSession().catch(() => undefined);
            setState({ step: "login" });
          }}
          onSessionEnded={() => {
            void clearSession().catch(() => undefined);
            setState({ step: "login", notice: "sessionEnded" });
          }}
        />
      );
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
