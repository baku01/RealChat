import { watch } from "node:fs";
import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import { createAllowList, createProxy } from "./proxy.ts";

/** O que o Claude Code e o Codex precisam para entrar na conta e responder. */
const REQUIRED = [
  "api.anthropic.com", "claude.ai", "claude.com", "platform.claude.com", "sso.claude.com",
  "chatgpt.com", "auth.openai.com", "api.openai.com",
];

const directory = process.env.LUME_SOCKETS_DIR ?? "/run/lume-sockets";
const allowed = createAllowList([...REQUIRED, ...(process.env.LUME_EGRESS_ALLOW ?? "").split(",")]);
const servers = new Map<string, Server>();

/** Um socket por usuário, na pasta que só o container dele enxerga. */
async function listen(user: string): Promise<void> {
  const path = join(directory, user, "egress.sock");
  const server = createProxy({ allowed, onRefused: (host) => console.log(`${user}: recusado ${host}`) });
  servers.set(user, server);
  server.on("error", (error) => {
    console.error(`${user}:`, error);
    servers.delete(user);
  });
  await rm(path, { force: true });
  server.listen(path, () => void chmod(path, 0o666).catch(() => {}));
}

let scanning = Promise.resolve();
const scan = () =>
  (scanning = scanning.then(async () => {
    const users = new Set((await readdir(directory)).filter((name) => /^[0-9a-f-]{36}$/.test(name)));
    for (const user of users) if (!servers.has(user)) await listen(user);
    for (const [user, server] of servers) {
      if (users.has(user)) continue;
      servers.delete(user);
      server.close();
      server.closeAllConnections();
    }
  }).catch((error) => console.error("falha ao ler os usuários:", error)));

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(0));

await mkdir(directory, { recursive: true });
watch(directory, () => void scan());
await scan();
console.log("proxy de saída pronto");
