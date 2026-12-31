import { useEffect, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import type { ConversationDetail, Person } from "@lume/contracts";
import { ConfirmDialog, Dialog, Field, Notice, useSubmit, useText } from "@lume/ui";
import { fileName, toMarkdown } from "./export.ts";
import { saveText } from "./native.ts";
import { useStore } from "./store.ts";

function RenameDialog({ id, title, onClose }: { id: string; title: string; onClose: () => void }) {
  const { t, error: errorText } = useText();
  const { store } = useStore();
  const [value, setValue] = useState(title);
  const { busy, error, submit } = useSubmit(async () => {
    await store.update(id, { title: value });
    onClose();
  });
  return (
    <Dialog title={t("rename")} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label={t("title")} required autoFocus maxLength={200} value={value} onChange={(event) => setValue(event.target.value)} />
        {error && <Notice>{errorText(error)}</Notice>}
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t("cancel")}
          </button>
          <button className="primary" disabled={busy || !value.trim()}>
            {t("save")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ShareDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { t, error: errorText } = useText();
  const { store } = useStore();
  const [people, setPeople] = useState<Person[] | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const load = useSubmit(async () => {
    const [everyone, shared] = await Promise.all([store.client.people(), store.client.shares(id)]);
    setPeople(everyone);
    setChosen(new Set(shared));
  });
  const save = useSubmit(async () => {
    await store.client.setShares(id, [...chosen]);
    onClose();
  });
  useEffect(() => void load.submit(), []);
  const toggle = (person: string) => {
    const next = new Set(chosen);
    if (!next.delete(person)) next.add(person);
    setChosen(next);
  };
  const error = load.error ?? save.error;
  return (
    <Dialog title={t("share")} onClose={onClose}>
      <form onSubmit={save.submit}>
        <p>{t("shareText")}</p>
        {load.busy && <p>{t("loading")}</p>}
        {people?.length === 0 && <p>{t("nobodyToShare")}</p>}
        {people && people.length > 0 && (
          <ul className="people">
            {people.map((person) => (
              <li key={person.id}>
                <label>
                  <input type="checkbox" checked={chosen.has(person.id)} onChange={() => toggle(person.id)} />
                  <span>
                    {person.name} <span className="muted">{person.email}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
        {error && <Notice>{errorText(error)}</Notice>}
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t("cancel")}
          </button>
          <button className="primary" disabled={!people || save.busy}>
            {t("save")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConversationMenu({ detail }: { detail: ConversationDetail }) {
  const { t, error: errorText } = useText();
  const { store } = useStore();
  const { conversation } = detail;
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState<"rename" | "share" | "delete" | null>(null);
  const [exportFailed, setExportFailed] = useState(false);
  const [failure, setFailure] = useState<ReturnType<typeof store.failed> | null>(null);
  const mine = conversation.sharedBy === null;

  const item = (label: string, action: () => void, danger = false) => (
    <button
      type="button"
      className={danger ? "danger" : undefined}
      onClick={() => {
        menu.current?.hidePopover();
        action();
      }}
    >
      {label}
    </button>
  );
  const update = (body: Parameters<typeof store.update>[1]) => () => {
    setFailure(null);
    store.update(conversation.id, body).catch((error: unknown) => setFailure(store.failed(error)));
  };

  return (
    <>
      <button ref={button} className="icon menu-button" aria-label={t("menu")} title={t("menu")} popoverTarget="conversation-menu">
        <MoreHorizontal size={18} />
      </button>
      <div
        id="conversation-menu"
        className="menu"
        popover="auto"
        ref={menu}
        onBeforeToggle={({ currentTarget }) => {
          const { bottom, right } = button.current!.getBoundingClientRect();
          currentTarget.style.top = `${bottom + 4}px`;
          currentTarget.style.right = `${document.documentElement.clientWidth - right}px`;
        }}
      >
        {mine && item(t("rename"), () => setDialog("rename"))}
        {mine && item(t(conversation.pinned ? "unpin" : "pin"), update({ pinned: !conversation.pinned }))}
        {mine && item(t(conversation.archived ? "unarchive" : "archive"), update({ archived: !conversation.archived }))}
        {mine && store.user.features.includes("share") && item(t("share"), () => setDialog("share"))}
        {item(t("exportChat"), () => {
          setExportFailed(false);
          saveText(fileName(conversation.title), toMarkdown(detail, store.user.name)).catch(() => setExportFailed(true));
        })}
        {mine && item(t("delete"), () => setDialog("delete"), true)}
      </div>
      {(failure || exportFailed) && <Notice>{failure ? errorText(failure) : t("exportFailed")}</Notice>}
      {dialog === "rename" && <RenameDialog id={conversation.id} title={conversation.title} onClose={() => setDialog(null)} />}
      {dialog === "share" && <ShareDialog id={conversation.id} onClose={() => setDialog(null)} />}
      {dialog === "delete" && (
        <ConfirmDialog
          title={t("deleteChatTitle")}
          text={t("deleteChatText")}
          confirm={t("delete")}
          onClose={() => setDialog(null)}
          onConfirm={() => store.remove(conversation.id)}
        />
      )}
    </>
  );
}
