// A conversa é uma árvore; na tela aparece um caminho, da primeira mensagem até `leafId`.
import type { Message } from "@lume/contracts";

export interface Step {
  message: Message;
  /** Versões desta mesma mensagem, da mais antiga para a mais nova. */
  versions: Message[];
}

const byAge = (a: Message, b: Message) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

export function pathTo(messages: readonly Message[], leafId: string | null): Step[] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const steps: Step[] = [];
  let current = leafId ? byId.get(leafId) : undefined;
  while (current && steps.length <= messages.length) {
    const { parentId } = current;
    const versions = messages.filter((message) => message.parentId === parentId).sort(byAge);
    steps.unshift({ message: current, versions });
    current = parentId ? byId.get(parentId) : undefined;
  }
  return steps;
}

/** Ao trocar de versão, continua pela resposta mais recente abaixo dela. */
export function newestLeaf(messages: readonly Message[], fromId: string): string {
  let leaf = fromId;
  while (true) {
    const next = messages.filter((message) => message.parentId === leaf).sort(byAge).at(-1);
    if (!next) return leaf;
    leaf = next.id;
  }
}
