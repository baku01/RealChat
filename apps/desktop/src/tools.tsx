import { Bot, Check, ChevronRight, FilePen, FileText, Globe, Search, Terminal, Wrench, X, type LucideIcon } from "lucide-react";
import type { Block, ToolKind } from "@lume/contracts";
import { useText, type MessageKey } from "@lume/ui";

const KINDS: Record<Exclude<ToolKind, "other">, { icon: LucideIcon; label: MessageKey }> = {
  command: { icon: Terminal, label: "kindCommand" },
  edit: { icon: FilePen, label: "kindEdit" },
  read: { icon: FileText, label: "kindRead" },
  search: { icon: Search, label: "kindSearch" },
  web: { icon: Globe, label: "kindWeb" },
  agent: { icon: Bot, label: "kindAgent" },
};

interface Tool {
  kind: ToolKind;
  name: string;
  input: unknown;
}

const fields = (input: unknown): Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

const WORKSPACE = /^\/home\/agent\/workspaces\/[0-9a-f-]{36}\/?/;
/** Dentro da pasta da conversa, o caminho completo só atrapalha. */
const shortPath = (path: string) => path.replace(WORKSPACE, "") || ".";

interface Change {
  path: string;
  removed: string | null;
  added: string | null;
  diff: string | null;
}

/** Alterações de arquivo no formato de cada provider: Edit e Write do Claude, `changes` do Codex. */
function changesOf(input: unknown): Change[] {
  const { file_path, notebook_path, old_string, new_string, content, new_source, changes } = fields(input);
  if (Array.isArray(changes)) {
    return changes.map((change) => {
      const { path, diff } = fields(change);
      return { path: text(path) ?? "", removed: null, added: null, diff: text(diff) };
    });
  }
  const path = text(file_path) ?? text(notebook_path);
  if (!path) return [];
  return [{ path, removed: text(old_string), added: text(new_string) ?? text(content) ?? text(new_source), diff: null }];
}

/** Uma linha que diz em que a ferramenta mexe. */
function summary({ kind, input }: Tool): string {
  const { command, file_path, path, pattern, query, url, description, prompt } = fields(input);
  if (kind === "edit") return changesOf(input).map((change) => shortPath(change.path)).join(", ");
  const found = text(command) ?? text(file_path) ?? text(pattern) ?? text(query) ?? text(url) ?? text(description) ?? text(prompt) ?? text(path);
  return found ? shortPath(found).split("\n", 1)[0]! : "";
}

const lines = (value: string, sign: string) => value.split("\n").map((line) => `${sign} ${line}`).join("\n");

/** O que será feito, por inteiro: é com isto que a pessoa decide autorizar. */
export function ToolInput({ kind, input }: Tool) {
  const { command, description, cwd } = fields(input);
  if (kind === "command" && text(command)) {
    return (
      <>
        {text(description) && <p className="muted">{text(description)}</p>}
        <pre tabIndex={0}>{text(command)}</pre>
        {text(cwd) && !WORKSPACE.test(text(cwd)!) && <p className="muted">{text(cwd)}</p>}
      </>
    );
  }
  const changes = kind === "edit" ? changesOf(input) : [];
  if (changes.length > 0) {
    return changes.map((change, index) => (
      <div key={index} className="change">
        <code>{shortPath(change.path)}</code>
        {change.diff && <pre tabIndex={0}>{change.diff}</pre>}
        {change.removed && <pre className="removed" tabIndex={0}>{lines(change.removed, "−")}</pre>}
        {change.added && <pre className="added" tabIndex={0}>{lines(change.added, "+")}</pre>}
      </div>
    ));
  }
  return <pre tabIndex={0}>{JSON.stringify(input, null, 2)}</pre>;
}

export function ToolTitle({ kind, name, input }: Tool) {
  const { t } = useText();
  const known = kind === "other" ? null : KINDS[kind];
  const Icon = known?.icon ?? Wrench;
  return (
    <>
      <Icon size={16} aria-hidden="true" />
      <span>{known ? t(known.label) : name}</span>
      <code>{summary({ kind, name, input })}</code>
    </>
  );
}

type ToolBlock = Extract<Block, { type: "tool" }>;

export function ToolCard({ block, blocks, running }: { block: ToolBlock; blocks: readonly Block[]; running: boolean }) {
  const { t } = useText();
  const children = blocks.filter((item): item is ToolBlock => item.type === "tool" && item.parentId === block.id);
  const status = block.ok === true ? "toolDone" : block.ok === false ? "toolFailed" : running ? "toolRunning" : "toolStopped";
  return (
    <details className="tool">
      <summary>
        <ChevronRight size={16} className="chevron" aria-hidden="true" />
        <ToolTitle {...block} />
        <span className={`tool-status ${status}`} role="img" aria-label={t(status)} title={t(status)}>
          {status === "toolDone" ? <Check size={16} /> : status === "toolRunning" ? <span className="spinner" /> : <X size={16} />}
        </span>
      </summary>
      <div className="tool-body">
        <ToolInput {...block} />
        {children.map((child) => (
          <ToolCard key={child.id} block={child} blocks={blocks} running={running} />
        ))}
        {block.output && (
          <>
            <p className="muted">{t("toolOutput")}</p>
            <pre tabIndex={0}>{block.output}</pre>
          </>
        )}
      </div>
    </details>
  );
}
