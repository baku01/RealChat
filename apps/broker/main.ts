import { chmod, rm } from "node:fs/promises";
import { createContainers } from "./containers.ts";
import { createDocker } from "./docker.ts";
import { createBroker } from "./server.ts";

function positive(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  if (!(value > 0)) throw new Error(`${name} precisa ser um número maior que zero`);
  return value;
}

const socket = process.env.LUME_BROKER_SOCKET ?? "/run/lume-broker/broker.sock";
const containers = createContainers(createDocker(process.env.DOCKER_SOCKET ?? "/var/run/docker.sock"), {
  image: process.env.LUME_AGENT_IMAGE ?? "lume-agent",
  socketsVolume: process.env.LUME_SOCKETS_VOLUME ?? "lume-sockets",
  cpus: positive("LUME_CPUS", 2),
  memoryMb: positive("LUME_MEMORY_MB", 4_096),
  diskGb: process.env.LUME_DISK_GB === "off" ? null : positive("LUME_DISK_GB", 20),
  pids: positive("LUME_PIDS", 512),
  runtime: process.env.LUME_RUNTIME || null,
});

try {
  await containers.check();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
const server = createBroker(containers);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close(() => process.exit(0)));
await rm(socket, { force: true });
server.listen(socket, async () => {
  // O volume deste socket só é montado aqui e na API, que roda com outro usuário.
  await chmod(socket, 0o666);
  console.log("broker pronto");
});
