import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PROVIDER_NAMES, type ConversationDetail, type ProviderId } from "@lume/contracts";
import { Notice, useSubmit, useText } from "@lume/ui";
import { Accounts } from "./accounts.tsx";
import { Composer } from "./composer.tsx";
import { ConversationMenu } from "./menu.tsx";
import { AssistantMessage, PermissionCard, UserMessage } from "./message.tsx";
import { useStore } from "./store.ts";
import { pathTo } from "./tree.ts";

function ModelSelect({ provider, value, disabled, onChange }: { provider: ProviderId; value: string | null; disabled?: boolean; onChange: (model: string | null) => void }) {
  const { t } = useText();
  const { state } = useStore();
  const status = state.providers?.find((item) => item.id === provider);
  if (!status || (status.models.length === 0 && value === null)) return null;
  const standard = status.defaultModel ? `${t("modelDefault")} (${status.defaultModel})` : t("modelDefault");
  // Um modelo retirado pelo administrador continua visível para a pessoa entender por que precisa trocar.
  const models = value && !status.models.includes(value) ? [value, ...status.models] : status.models;
  return (
    <select aria-label={t("model")} disabled={disabled} value={value ?? ""} onChange={(event) => onChange(event.target.value || null)}>
      <option value="">{standard}</option>
      {models.map((model) => (
        <option key={model} value={model}>
          {model}
        </option>
      ))}
    </select>
  );
}

const LAST_PROVIDER = "lume.provider";

export function NewConversation({ header }: { header: ReactNode }) {
  const { t } = useText();
  const { store, state } = useStore();
  const [chosen, setChosen] = useState(() => localStorage.getItem(LAST_PROVIDER));
  const [model, setModel] = useState<string | null>(null);
  const providers = state.providers ?? [];
  const provider =
    providers.find((item) => item.id === chosen) ?? providers.find((item) => item.account.connected) ?? providers[0];
  return (
    <main className="conversation">
      <header>{header}</header>
      <div className="welcome">
        <h1>{t("welcome")}</h1>
        {state.providers?.length === 0 && <p>{t("noProviders")}</p>}
        {provider && (
          <>
            <Composer
              disabled={!provider.account.connected}
              onSend={(text) => store.create({ provider: provider.id, model, text })}
            >
              <select
                aria-label={t("provider")}
                value={provider.id}
                onChange={(event) => {
                  setChosen(event.target.value);
                  setModel(null);
                  localStorage.setItem(LAST_PROVIDER, event.target.value);
                }}
              >
                {providers.map((item) => (
                  <option key={item.id} value={item.id}>
                    {PROVIDER_NAMES[item.id]}
                  </option>
                ))}
              </select>
              <ModelSelect provider={provider.id} value={model} onChange={setModel} />
            </Composer>
            {!provider.account.connected && (
              <section className="connect-first">
                <p>{t("connectFirst")}</p>
                <Accounts only={provider.id} />
              </section>
            )}
          </>
        )}
      </div>
    </main>
  );
}

export function ConversationView({ detail, header, onConnect }: { detail: ConversationDetail; header: ReactNode; onConnect: () => void }) {
  const { t, error: errorText } = useText();
  const { store } = useStore();
  const { conversation, messages, permissions } = detail;
  const steps = useMemo(() => pathTo(messages, conversation.activeLeafId), [messages, conversation.activeLeafId]);
  const last = steps.at(-1)?.message;
  const running = messages.some((message) => message.status === "running");
  const readOnly = conversation.sharedBy !== null;
  const copy = useSubmit(async () => {
    if (last) await store.branch(conversation.id, last.id);
  });

  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    following.current = true;
  }, [conversation.id, steps.length]);
  // Acompanha o texto novo, a menos que a pessoa tenha rolado para ler algo acima.
  useLayoutEffect(() => {
    if (following.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [steps, permissions]);

  return (
    <main className="conversation">
      <header>
        {header}
        <h1 title={conversation.title}>{conversation.title}</h1>
        <span className="muted">{PROVIDER_NAMES[conversation.provider]}</span>
        <ConversationMenu key={conversation.id} detail={detail} />
      </header>
      <div
        className="scroller"
        ref={scroller}
        onScroll={({ currentTarget: area }) => {
          following.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
        }}
      >
        <div className="messages">
          {steps.map((step) => {
            const props = { step, conversationId: conversation.id, readOnly, busy: running, onConnect };
            return step.message.role === "user" ? (
              <UserMessage key={step.message.id} {...props} />
            ) : (
              <AssistantMessage key={step.message.id} {...props} />
            );
          })}
          {permissions.map((permission) => (
            <PermissionCard key={permission.id} permission={permission} />
          ))}
        </div>
      </div>
      {readOnly ? (
        <footer className="read-only">
          <span>
            {t("sharedByText")} {conversation.sharedBy}. {t("readOnly")}
          </span>
          <button disabled={copy.busy || last?.role !== "assistant" || last.status === "running"} onClick={() => copy.submit()}>
            {t("continueCopy")}
          </button>
          {copy.error && <Notice>{errorText(copy.error)}</Notice>}
        </footer>
      ) : (
        <Composer
          key={conversation.id}
          running={running}
          onSend={(text) => store.send(conversation.id, last?.id ?? null, text)}
          onStop={() => store.client.stop(conversation.id)}
        >
          <ModelSelect
            provider={conversation.provider}
            value={conversation.model}
            disabled={running}
            onChange={(model) => void store.update(conversation.id, { model }).catch(store.failed)}
          />
        </Composer>
      )}
    </main>
  );
}
