import { memo, useEffect, useRef, useState, type ComponentProps } from "react";
import { Check, Copy } from "lucide-react";
import Markdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import "katex/dist/katex.min.css";
import { useText } from "@lume/ui";
import { openExternal } from "./native.ts";

export function CopyButton({ text, label, className = "icon" }: { text: () => string; label: string; className?: string }) {
  const { t } = useText();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);
  const name = copied ? t("copied") : label;
  return (
    <button
      type="button"
      className={className}
      aria-label={name}
      title={name}
      onClick={() => navigator.clipboard.writeText(text()).then(() => setCopied(true), () => {})}
    >
      {copied ? <Check size={16} /> : <Copy size={16} />}
    </button>
  );
}

function CodeBlock({ node: _node, ...props }: ComponentProps<"pre"> & { node?: unknown }) {
  const { t } = useText();
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="code-block">
      <CopyButton label={t("copyCode")} text={() => ref.current?.textContent ?? ""} />
      <pre ref={ref} tabIndex={0} {...props} />
    </div>
  );
}

function ExternalLink({ href = "", children }: ComponentProps<"a">) {
  return (
    <a
      href={href}
      title={href}
      onClick={(event) => {
        event.preventDefault();
        void openExternal(href).catch(() => {});
      }}
    >
      {children}
    </a>
  );
}

const components: Components = {
  pre: CodeBlock,
  a: ({ href, children }) => <ExternalLink href={href}>{children}</ExternalLink>,
  // Carregar uma imagem externa avisaria outro servidor de que a mensagem foi lida; vira um link.
  img: ({ src, alt }) => <ExternalLink href={typeof src === "string" ? src : ""}>{alt || String(src ?? "")}</ExternalLink>,
  table: ({ node: _node, ...props }) => (
    <div className="scroll">
      <table {...props} />
    </div>
  ),
};

export const RichText = memo(function RichText({ text }: { text: string }) {
  return (
    <div className="rich">
      <Markdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={components}>
        {text}
      </Markdown>
    </div>
  );
});
