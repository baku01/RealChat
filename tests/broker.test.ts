import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { createContainers, type Settings } from "../apps/broker/containers.ts";
import { DockerError, type Docker } from "../apps/broker/docker.ts";
import { createBroker } from "../apps/broker/server.ts";

const settings: Settings = {
  image: "lume-agent",
  socketsVolume: "lume-sockets",
  cpus: 2,
  memoryMb: 4_096,
  diskGb: 20,
  pids: 512,
  runtime: null,
};

// Docker de mentira com um container por nome; o de verdade é usado em tests/docker.
let calls: { method: string; path: string; body: any }[] = [];
let container: { Id: string; Image: string; State: { Running: boolean }; HostConfig: object } | null = null;
let image = "imagem-1";
const docker: Docker = async <T>(method: string, path: string, body?: any) => {
  calls.push({ method, path, body });
  if (path.startsWith("/images/")) return { Id: image } as T;
  if (path.endsWith("/json") && !container) throw new DockerError(404, "não existe");
  if (path.endsWith("/json")) return container as T;
  if (path.startsWith("/containers/create")) {
    const { NanoCpus, Memory } = body.HostConfig;
    container = { Id: "c1", Image: image, State: { Running: false }, HostConfig: { NanoCpus, Memory } };
  }
  if (path.endsWith("/start")) container!.State.Running = true;
  if (method === "DELETE" && path.startsWith("/containers/")) container = null;
  return null as T;
};

const server = createBroker(createContainers(docker, settings));
let address: string;
before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
beforeEach(() => {
  calls = [];
  container = null;
  image = "imagem-1";
});

const post = (path: string, body?: unknown) =>
  fetch(address + path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const limits = { cpus: null, memoryMb: null, replace: false };

test("o broker recusa tudo que não seja um id e limites válidos, sem falar com o Docker", async () => {
  const id = randomUUID();
  const invalid: [string, unknown][] = [
    ["/ensure/abc", limits],
    [`/ensure/${id}/../outro`, limits],
    [`/ensure/${"-".repeat(36)}`, limits],
    [`/exec/${id}`, limits],
    [`/ensure/${id}?privileged=true`, limits],
    [`/ensure/${id}`, { ...limits, cpus: 0 }],
    [`/ensure/${id}`, { ...limits, cpus: "2" }],
    [`/ensure/${id}`, { ...limits, memoryMb: 1 }],
    [`/ensure/${id}`, "texto"],
    [`/ensure/${id}`, { ...limits, extra: "x".repeat(2_000) }],
  ];
  for (const [path, body] of invalid) assert.equal((await post(path, body)).status, 400, `${path} ${JSON.stringify(body)}`);
  assert.equal((await fetch(`${address}/stop/${id}`)).status, 400);
  assert.deepEqual(calls, []);
});

test("o container nasce sem rede, sem privilégios, com limites e só com as pastas do usuário", async () => {
  const id = randomUUID();
  const response = await post(`/ensure/${id}`, { cpus: 0.5, memoryMb: 512, replace: false, Image: "outra", Privileged: true });
  assert.deepEqual(await response.json(), { started: true });
  const { body } = calls.find((call) => call.path.startsWith("/containers/create"))!;
  assert.equal(body.Image, "lume-agent");
  const { HostConfig: host } = body;
  assert.equal(host.NetworkMode, "none");
  assert.equal(host.ReadonlyRootfs, true);
  assert.deepEqual(host.CapDrop, ["ALL"]);
  assert.deepEqual(host.SecurityOpt, ["no-new-privileges:true"]);
  assert.equal(host.Privileged, undefined);
  assert.deepEqual([host.NanoCpus, host.Memory, host.MemorySwap, host.PidsLimit], [5e8, 512 * 1024 ** 2, 512 * 1024 ** 2, 512]);
  assert.deepEqual(host.Mounts.map((mount: any) => [mount.Type, mount.Source]), [
    ["volume", `lume-user-${id}`],
    ["volume", "lume-sockets"],
  ]);
  assert.equal(host.Mounts[1].ReadOnly, true);
  assert.equal(host.Mounts[1].VolumeOptions.Subpath, id);
  const volume = calls.find((call) => call.path === "/volumes/create")!;
  assert.deepEqual(volume.body.DriverOpts, { size: "20G" });
});

test("limites mudam com o container no ar e uma imagem nova só entra quando ele está livre", async () => {
  const id = randomUUID();
  await post(`/ensure/${id}`, limits);
  assert.deepEqual(await (await post(`/ensure/${id}`, limits)).json(), { started: false });

  await post(`/ensure/${id}`, { ...limits, cpus: 1 });
  assert.equal(calls.find((call) => call.path === "/containers/c1/update")?.body.NanoCpus, 1e9);

  image = "imagem-2";
  assert.deepEqual(await (await post(`/ensure/${id}`, limits)).json(), { started: false });
  assert.deepEqual(await (await post(`/ensure/${id}`, { ...limits, replace: true })).json(), { started: true });
  assert.ok(!calls.some((call) => call.method === "DELETE" && call.path.startsWith("/volumes/")), "os arquivos ficam");

  await post(`/remove/${id}`);
  assert.ok(calls.some((call) => call.method === "DELETE" && call.path === `/volumes/lume-user-${id}`));
});
