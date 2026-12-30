import { createClaude } from "./claude.ts";
import { createCodex } from "./codex.ts";
import type { Provider, ProviderId } from "./provider.ts";

export * from "./provider.ts";
export { createClaude, createCodex };

export const createProviders = (): Record<ProviderId, Provider> => ({
  claude: createClaude(),
  codex: createCodex(),
});
