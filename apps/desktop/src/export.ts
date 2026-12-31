import { blocksText, PROVIDER_NAMES, type ConversationDetail } from "@lume/contracts";
import { pathTo } from "./tree.ts";

/** Markdown do ramo que está na tela, só com o texto das mensagens. */
export function toMarkdown({ conversation, messages }: ConversationDetail, you: string): string {
  const parts = pathTo(messages, conversation.activeLeafId).map(({ message }) => {
    const author = message.role === "user" ? you : PROVIDER_NAMES[conversation.provider];
    return `## ${author}\n\n${blocksText(message.blocks) || "—"}`;
  });
  return `# ${conversation.title}\n\n${parts.join("\n\n")}\n`;
}

export const fileName = (title: string): string =>
  `${title.replace(/[\\/:*?"<>|\p{Cc}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "conversa"}.md`;
