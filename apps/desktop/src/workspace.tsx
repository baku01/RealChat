import { useEffect, useMemo, useState } from "react";
import { PanelLeft, Pin, Plus, Settings } from "lucide-react";
import type { User } from "@lume/contracts";
import { Dialog, Logo, Notice, PasswordForm, PreferencesFields, useSubmit, useText, type Client } from "@lume/ui";
import { Accounts } from "./accounts.tsx";
import { ConversationView, NewConversation } from "./conversation.tsx";
import type { Session } from "./session.ts";
import { createStore, StoreContext, useStore, type View } from "./store.ts";

const SEARCH_DELAY_MS = 250;

function Sidebar({ onSettings, onNavigate }: { onSettings: () => void; onNavigate: () => void }) {
  const { t, error: errorText } = useText();
  const { store, state } = useStore();
  const [search, setSearch] = useState(state.search);
  useEffect(() => {
    if (search.trim() === state.search) return;
    const timer = setTimeout(() => store.show({ search: search.trim() }), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search]);
  const views: { value: View; label: string }[] = [
    { value: "active", label: t("viewActive") },
    { value: "archived", label: t("viewArchived") },
    { value: "shared", label: t("viewShared") },
  ];
  const open = (id: string | null) => {
    store.open(id);
    onNavigate();
  };
  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <Logo />
        <button className="icon" aria-label={t("settings")} title={t("settings")} onClick={onSettings}>
          <Settings size={18} />
        </button>
      </div>
      <button className="new-chat" onClick={() => open(null)}>
        <Plus size={18} aria-hidden="true" /> {t("newChat")}
      </button>
      <input type="search" aria-label={t("searchChats")} placeholder={t("searchChats")} value={search} onChange={(event) => setSearch(event.target.value)} />
      <select aria-label={t("viewActive")} value={state.view} onChange={(event) => store.show({ view: event.target.value as View })}>
        {views.map((view) => (
          <option key={view.value} value={view.value}>
            {view.label}
          </option>
        ))}
      </select>
      <nav aria-label={t("viewActive")}>
        {state.listError && (
          <>
            <Notice>{errorText(state.listError)}</Notice>
            <button onClick={() => store.retryList()}>{t("retry")}</button>
          </>
        )}
        {!state.conversations && !state.listError && <p className="muted">{t("loading")}</p>}
        {state.conversations?.length === 0 && <p className="muted">{t(state.search ? "noResults" : "noChats")}</p>}
        {state.conversations?.map((conversation) => (
          <button
            key={conversation.id}
            className="chat-link"
            aria-current={conversation.id === state.openId ? "page" : undefined}
            title={conversation.title}
            onClick={() => open(conversation.id)}
          >
            <span>{conversation.title}</span>
            {conversation.pinned && <Pin size={14} role="img" aria-label={t("pinned")} />}
            {state.waiting.has(conversation.id) ? (
              <span className="badge" role="img" aria-label={t("permissionTitle")} title={t("permissionTitle")} />
            ) : (
              conversation.running && <span className="spinner" role="img" aria-label={t("running")} />
            )}
          </button>
        ))}
        {state.more && (
          <button className="link" onClick={() => store.loadMore()}>
            {t("loadMore")}
          </button>
        )}
      </nav>
    </aside>
  );
}

function SettingsDialog({ session, onUser, onSignOut, onClose }: { session: Session; onUser: (user: User) => void; onSignOut: () => Promise<void>; onClose: () => void }) {
  const { t, error: errorText } = useText();
  const { store } = useStore();
  const signOut = useSubmit(onSignOut);
  return (
    <Dialog title={t("settings")} onClose={onClose}>
      <div className="stack settings">
        <section>
          <h3>{t("accounts")}</h3>
          <p className="muted">{t("accountsText")}</p>
          <Accounts />
        </section>
        <section>
          <h3>{t("preferences")}</h3>
          <PreferencesFields />
        </section>
        <section>
          <h3>{t("changePassword")}</h3>
          <PasswordForm client={store.client} onChanged={onUser} />
        </section>
        <section>
          <p className="muted">
            {t("signedInAs")} {store.user.email} · {new URL(session.server).host}
          </p>
          {signOut.error && <Notice>{errorText(signOut.error)}</Notice>}
          <div className="actions">
            <button disabled={signOut.busy} onClick={() => signOut.submit()}>
              {t("signOut")}
            </button>
            <button className="primary" onClick={onClose}>
              {t("close")}
            </button>
          </div>
        </section>
      </div>
    </Dialog>
  );
}

function Panes({ session, stored, onUser, onSignOut }: { session: Session; stored: boolean; onUser: (user: User) => void; onSignOut: () => Promise<void> }) {
  const { t, error: errorText } = useText();
  const { store, state } = useStore();
  const [settings, setSettings] = useState(false);
  /** Só tem efeito em janelas estreitas, onde a lista cobre a conversa. */
  const [listOpen, setListOpen] = useState(false);
  const header = (
    <button className="icon list-toggle" aria-label={t("showSidebar")} title={t("showSidebar")} onClick={() => setListOpen(true)}>
      <PanelLeft size={18} />
    </button>
  );
  return (
    <div className={listOpen ? "workspace list-open" : "workspace"}>
      <Sidebar onSettings={() => setSettings(true)} onNavigate={() => setListOpen(false)} />
      <button className="backdrop" aria-label={t("close")} tabIndex={listOpen ? 0 : -1} onClick={() => setListOpen(false)} />
      <div className="pane">
        {!state.online && state.providers && <Notice>{t("offline")}</Notice>}
        {!stored && <Notice>{t("keychainFailed")}</Notice>}
        {state.openId === null ? (
          <NewConversation header={header} />
        ) : state.detail ? (
          <ConversationView detail={state.detail} header={header} onConnect={() => setSettings(true)} />
        ) : (
          <main className="conversation">
            <header>{header}</header>
            {state.detailError ? (
              <div className="welcome">
                <Notice>{errorText(state.detailError)}</Notice>
                <button onClick={() => store.retryDetail()}>{t("retry")}</button>
              </div>
            ) : (
              <p className="welcome">{t("loading")}</p>
            )}
          </main>
        )}
      </div>
      {settings && <SettingsDialog session={session} onUser={onUser} onSignOut={onSignOut} onClose={() => setSettings(false)} />}
    </div>
  );
}

export function Workspace({ client, user, onSessionEnded, ...props }: { session: Session; client: Client; user: User; stored: boolean; onUser: (user: User) => void; onSignOut: () => Promise<void>; onSessionEnded: () => void }) {
  const store = useMemo(() => createStore(props.session, client, user, onSessionEnded), [props.session, client, user.id]);
  useEffect(() => store.start(), [store]);
  return (
    <StoreContext.Provider value={store}>
      <Panes {...props} />
    </StoreContext.Provider>
  );
}
