import { memo, useDeferredValue, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, GitBranch, Pencil, RefreshCw } from "lucide-react";
import { blocksText, type Block, type Decision, type PendingPermission } from "@lume/contracts";
import { Notice, useSubmit, useText } from "@lume/ui";
import { CopyButton, RichText } from "./markdown.tsx";
import { useStore } from "./store.ts";
import { ToolCard, ToolInput, ToolTitle } from "./tools.tsx";
import type { Step } from "./tree.ts";

function Versions({ message, versions }: Step) {
  const { t } = useText();
  const { store } = useStore();
  if (versions.length < 2) return null;
  const index = versions.findIndex((version) => version.id === message.id);
  const go = (to: number) => () => void store.selectVersion(versions[to]!.id).catch(store.failed);
  return (
    <span className="versions">
      <button className="icon" aria-label={t("previousVersion")} title={t("previousVersion")} disabled={index === 0} onClick={go(index - 1)}>
        <ChevronLeft size={16} />
      </button>
      {index + 1}/{versions.length}
      <button className="icon" aria-label={t("nextVersion")} title={t("nextVersion")} disabled={index === versions.length - 1} onClick={go(index + 1)}>
        <ChevronRight size={16} />
      </button>
    </span>
  );
}

function LiveText({ text }: { text: string }) {
  // Em respostas longas, a tela pula quadros em vez de travar enquanto o texto chega.
  return <RichText text={useDeferredValue(text)} />;
}

const Blocks = memo(function Blocks({ blocks, running }: { blocks: readonly Block[]; running: boolean }) {
  const { t } = useText();
  return blocks.map((block) => {
    if (block.type === "text") return <LiveText key={`text:${block.id}`} text={block.text} />;
    if (block.type === "reasoning") {
      return (
        <details key={`reasoning:${block.id}`} className="tool">
          <summary>
            <ChevronRight size={16} className="chevron" aria-hidden="true" />
            <span>{t("reasoning")}</span>
          </summary>
          <div className="tool-body">
            <LiveText text={block.text} />
          </div>
        </details>
      );
    }
    // As de um subagente aparecem dentro da ferramenta que o iniciou.
    if (block.parentId && blocks.some((other) => other.type === "tool" && other.id === block.parentId)) return null;
    return <ToolCard key={`tool:${block.id}`} block={block} blocks={blocks} running={running} />;
  });
});

interface Props {
  step: Step;
  conversationId: string;
  readOnly: boolean;
  /** Há uma resposta em andamento na conversa. */
  busy: boolean;
  onConnect: () => void;
}

export function UserMessage({ step, conversationId, readOnly, busy }: Props) {
  const { t, error: errorText } = useText();
  const { store } = useStore();
  const { message } = step;
  const original = blocksText(message.blocks);
  const [draft, setDraft] = useState<string | null>(null);
  const edit = useSubmit(async () => {
    if (!draft?.trim()) return;
    await store.send(conversationId, message.parentId, draft);
    setDraft(null);
  });
  if (draft !== null) {
    return (
      <form className="edit" onSubmit={edit.submit}>
        <textarea aria-label={t("editMessage")} autoFocus rows={4} value={draft} onChange={(event) => setDraft(event.target.value)} />
        {edit.error && <Notice>{errorText(edit.error)}</Notice>}
        <div className="actions">
          <button type="button" onClick={() => setDraft(null)}>
            {t("cancel")}
          </button>
          <button className="primary" disabled={edit.busy || busy || !draft.trim()}>
            {t("send")}
          </button>
        </div>
      </form>
    );
  }
  return (
    <article className="message user">
      <div className="bubble">{original}</div>
      <div className="message-actions">
        <Versions {...step} />
        <CopyButton label={t("copy")} text={() => original} />
        {!readOnly && (
          <button className="icon" aria-label={t("editMessage")} title={t("editMessage")} disabled={busy} onClick={() => setDraft(original)}>
            <Pencil size={16} />
          </button>
        )}
      </div>
    </article>
  );
}

export function AssistantMessage({ step, conversationId, readOnly, busy, onConnect }: Props) {
  const { t, error: errorText, agentError } = useText();
  const { store } = useStore();
  const { message } = step;
  const running = message.status === "running";
  const again = useSubmit(() => store.regenerate(conversationId, message.id));
  const branch = useSubmit(() => store.branch(conversationId, message.id));
  const failure = again.error ?? branch.error;
  return (
    <article className="message assistant" aria-busy={running}>
      <Blocks blocks={message.blocks} running={running} />
      {running && (
        <p className="muted working" role="status">
          <span className="spinner" /> {message.blocks.length === 0 ? t("starting") : t("running")}
        </p>
      )}
      {message.status === "stopped" && <p className="muted">{t("stoppedText")}</p>}
      {message.status === "failed" && message.error && (
        <div className="notice error" role="alert">
          <p>{agentError(message.error.code)}</p>
          {message.error.message && message.error.code !== "not_connected" && <p className="muted">{message.error.message}</p>}
          {message.error.code === "not_connected" && !readOnly && <button onClick={onConnect}>{t("connect")}</button>}
        </div>
      )}
      {failure && <Notice>{errorText(failure)}</Notice>}
      {!running && (
        <div className="message-actions">
          <Versions {...step} />
          <CopyButton label={t("copy")} text={() => blocksText(message.blocks)} />
          {!readOnly && (
            <>
              <button className="icon" aria-label={t("regenerate")} title={t("regenerate")} disabled={busy || again.busy} onClick={() => again.submit()}>
                <RefreshCw size={16} />
              </button>
              <button className="icon" aria-label={t("branch")} title={t("branch")} disabled={branch.busy} onClick={() => branch.submit()}>
                <GitBranch size={16} />
              </button>
            </>
          )}
        </div>
      )}
    </article>
  );
}

export function PermissionCard({ permission }: { permission: PendingPermission }) {
  const { t, error: errorText } = useText();
  const { store } = useStore();
  const { conversationId, id, request } = permission;
  const decision = useRef<Decision>("deny");
  const { busy, error, submit } = useSubmit(() => store.client.decide(conversationId, id, decision.current));
  const answer = (value: Decision) => () => {
    decision.current = value;
    void submit();
  };
  return (
    <section className="permission" role="alertdialog" aria-label={t("permissionTitle")}>
      <h2>{t("permissionTitle")}</h2>
      <p className="permission-tool">
        <ToolTitle {...request} />
      </p>
      <ToolInput {...request} />
      {request.reason && <p className="muted">{request.reason}</p>}
      {error && error !== "not_found" && <Notice>{errorText(error)}</Notice>}
      <div className="actions">
        <button disabled={busy} onClick={answer("deny")}>
          {t("deny")}
        </button>
        {request.canAllowTurn && (
          <button disabled={busy} onClick={answer("allow_turn")}>
            {t("allowTurn")}
          </button>
        )}
        <button className="primary" disabled={busy} onClick={answer("allow")}>
          {t("allow")}
        </button>
      </div>
    </section>
  );
}
