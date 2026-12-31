import { useEffect, useRef, useState } from "react";
import { PROVIDER_NAMES, type LoginMethod, type LoginStarted, type ProviderId, type ProviderStatus } from "@lume/contracts";
import { Dialog, Field, Notice, useSubmit, useText } from "@lume/ui";
import { CopyButton } from "./markdown.tsx";
import { openExternal } from "./native.ts";
import { useStore } from "./store.ts";

/** Conduz o login oficial do provider. O Lume só repassa o código de uso único; a credencial fica no container. */
export function LoginDialog({ provider, method, onClose }: { provider: ProviderId; method: LoginMethod; onClose: () => void }) {
  const { t, error: errorText, agentError } = useText();
  const { store, state } = useStore();
  const [flow, setFlow] = useState<LoginStarted | null>(null);
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const started = useRef(false);
  const start = useSubmit(async () => {
    const next = await store.client.startProviderLogin(provider, method);
    setFlow(next);
    await openExternal(next.url).catch(() => {});
  });
  const confirm = useSubmit(async () => {
    await store.client.submitLoginCode(provider, code.trim());
    setCode("");
    setSent(true);
  });
  useEffect(() => {
    // O modo estrito do React monta duas vezes; o login só pode começar uma.
    if (started.current) return;
    started.current = true;
    store.clearLogin();
    void start.submit();
  }, []);

  const finished = state.login?.provider === provider ? state.login : null;
  useEffect(() => {
    if (finished && !finished.error) onClose();
  }, [finished]);
  const cancel = () => {
    if (!finished) void store.client.cancelProviderLogin(provider).catch(() => {});
    onClose();
  };

  return (
    <Dialog title={`${t("connect")}: ${PROVIDER_NAMES[provider]}`} onClose={cancel}>
      <div className="stack">
        {start.busy && (
          <p role="status">
            <span className="spinner" /> {t("loginPreparing")}
          </p>
        )}
        {start.error && <Notice>{errorText(start.error)}</Notice>}
        {finished?.error && <Notice>{agentError(finished.error)}</Notice>}
        {flow && !finished && (
          <>
            <p>{t("loginOpened")}</p>
            <button type="button" className="link start" onClick={() => void openExternal(flow.url).catch(() => {})}>
              {t("openPage")}
            </button>
            {flow.userCode && (
              <div>
                <p>{t("deviceCode")}</p>
                <p className="device-code">
                  <strong>{flow.userCode}</strong>
                  <CopyButton label={t("copy")} text={() => flow.userCode!} />
                </p>
              </div>
            )}
            {flow.needsCode && !sent ? (
              <form onSubmit={confirm.submit}>
                <Field label={t("pasteCode")} hint={t("pasteCodeHint")} required autoComplete="off" spellCheck={false} value={code} onChange={(event) => setCode(event.target.value)} />
                {confirm.error && <Notice>{errorText(confirm.error)}</Notice>}
                <div className="actions">
                  <button className="primary" disabled={confirm.busy || !code.trim()}>
                    {t("confirmCode")}
                  </button>
                </div>
              </form>
            ) : (
              <p className="muted" role="status">
                <span className="spinner" /> {t("loginWaiting")}
              </p>
            )}
          </>
        )}
        <div className="actions">
          <button type="button" onClick={cancel}>
            {t(finished || start.error ? "close" : "cancel")}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function AccountRow({ status, onLogin }: { status: ProviderStatus; onLogin: (method: LoginMethod) => void }) {
  const { t, error: errorText } = useText();
  const { store } = useStore();
  const { connected, label } = status.account;
  const check = useSubmit(async () => void (await store.client.refreshProvider(status.id)));
  const logout = useSubmit(() => store.client.logoutProvider(status.id));
  const failure = check.error ?? logout.error;
  return (
    <li>
      <div>
        <strong>{PROVIDER_NAMES[status.id]}</strong>
        <div className="muted">{connected ? (label ?? t("connected")) : t("notConnected")}</div>
      </div>
      <div className="actions">
        {connected ? (
          <button disabled={logout.busy} onClick={() => logout.submit()}>
            {t("disconnect")}
          </button>
        ) : (
          <>
            <button disabled={check.busy} onClick={() => check.submit()}>
              {t("checkAccount")}
            </button>
            {status.id === "claude" && <button onClick={() => onLogin("sso")}>{t("connectSso")}</button>}
            <button className="primary" onClick={() => onLogin("default")}>
              {t("connect")}
            </button>
          </>
        )}
      </div>
      {failure && <Notice>{errorText(failure)}</Notice>}
    </li>
  );
}

export function Accounts({ only }: { only?: ProviderId }) {
  const { t } = useText();
  const { state } = useStore();
  const [login, setLogin] = useState<{ provider: ProviderId; method: LoginMethod } | null>(null);
  if (!state.providers) return <p>{t("loading")}</p>;
  const shown = state.providers.filter((status) => !only || status.id === only);
  if (shown.length === 0) return <p>{t("noProviders")}</p>;
  return (
    <>
      <ul className="accounts">
        {shown.map((status) => (
          <AccountRow key={status.id} status={status} onLogin={(method) => setLogin({ provider: status.id, method })} />
        ))}
      </ul>
      {login && <LoginDialog {...login} onClose={() => setLogin(null)} />}
    </>
  );
}
