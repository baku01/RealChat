import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, Square } from "lucide-react";
import { MAX_MESSAGE, type ErrorCode } from "@lume/contracts";
import { errorCode, Notice, useText } from "@lume/ui";

const MAX_HEIGHT = 240;

export function Composer({
  running = false,
  disabled = false,
  onSend,
  onStop,
  children,
}: {
  running?: boolean;
  disabled?: boolean;
  onSend: (text: string) => Promise<void>;
  onStop?: () => Promise<void>;
  children?: ReactNode;
}) {
  const { t, error: errorText } = useText();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<ErrorCode | "network" | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const area = ref.current!;
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, MAX_HEIGHT)}px`;
  }, [draft]);

  const ready = !disabled && !running && !sending && draft.trim() !== "";
  async function send() {
    if (!ready) return;
    setSending(true);
    setError(null);
    try {
      await onSend(draft);
      setDraft("");
    } catch (caught) {
      setError(errorCode(caught));
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  }

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {error && <Notice>{errorText(error)}</Notice>}
      <div className="composer-box">
        <textarea
          ref={ref}
          rows={1}
          autoFocus
          maxLength={MAX_MESSAGE}
          aria-label={t("messageLabel")}
          placeholder={t("messagePlaceholder")}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // Durante a composição de acentos e ideogramas, Enter confirma o caractere.
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void send();
          }}
        />
        <div className="composer-bar">
          {children}
          {running ? (
            <button type="button" className="primary round" aria-label={t("stop")} title={t("stop")} onClick={() => onStop?.().catch((caught) => setError(errorCode(caught)))}>
              <Square size={16} fill="currentColor" />
            </button>
          ) : (
            <button className="primary round" aria-label={t("send")} title={t("send")} disabled={!ready}>
              <ArrowUp size={18} />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
