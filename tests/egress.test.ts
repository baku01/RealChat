import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { after, before, test } from "node:test";
import { createAllowList, createProxy, isPublicAddress } from "../apps/egress/proxy.ts";

const refused: string[] = [];
let target: Server;
let proxy: ReturnType<typeof createProxy>;
const listen = async (server: Server | typeof proxy) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
};

before(async () => {
  target = createServer((socket) => socket.on("error", () => {}).on("data", (data) => socket.end(`eco:${String(data)}`)));
  const port = await listen(target);
  const addresses: Record<string, string[]> = { "api.exemplo.com": ["127.0.0.1"], "interno.exemplo.com": [] };
  proxy = createProxy({
    allowed: createAllowList(["api.exemplo.com", "interno.exemplo.com"]),
    resolve: async (host) => addresses[host]!,
    port,
    maxTunnels: 2,
    onRefused: (host) => refused.push(host),
  });
  await listen(proxy);
});
after(() => {
  target.close();
  proxy.close();
});

/** Resposta completa do proxy a um pedido escrito à mão. */
async function ask(request: string, then?: string): Promise<string> {
  const socket = connect((proxy.address() as AddressInfo).port, "127.0.0.1");
  let received = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => {
    received += chunk;
    if (then && received.includes("200 Connection")) {
      socket.write(then);
      then = undefined;
    }
  });
  socket.write(request);
  await once(socket, "close");
  return received;
}
const tunnel = (address: string) => `CONNECT ${address} HTTP/1.1\r\nhost: ${address}\r\n\r\n`;

test("abre túnel só para os domínios liberados, na porta 443", async () => {
  assert.match(await ask(tunnel("api.exemplo.com:443"), "oi"), /200 Connection Established\r\n\r\neco:oi$/);
  assert.match(await ask(tunnel("API.exemplo.com:443"), "oi"), /eco:oi$/);
  for (const address of ["outro.com:443", "api.exemplo.com:80", "api.exemplo.com.outro.com:443", "127.0.0.1:443", "[::1]:443"]) {
    assert.match(await ask(tunnel(address)), /^HTTP\/1\.1 403/, address);
  }
  assert.ok(refused.includes("outro.com"));
  assert.match(await ask("GET http://api.exemplo.com/ HTTP/1.1\r\nhost: api.exemplo.com\r\nconnection: close\r\n\r\n"), /^HTTP\/1\.1 405/);
});

test("um domínio liberado que aponta para a rede interna não abre", async () => {
  assert.match(await ask(tunnel("interno.exemplo.com:443")), /^HTTP\/1\.1 502/);
  for (const address of [
    "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
    "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "2002:a00:1::1", "2001:db8::1", "64:ff9b::a00:1", "texto",
  ]) assert.equal(isPublicAddress(address), false, address);
  for (const address of ["1.1.1.1", "160.79.104.10", "2606:4700::1111"]) assert.equal(isPublicAddress(address), true, address);
});

test("há um limite de túneis por usuário e fechar libera a vaga", async () => {
  const open = async () => {
    const socket = connect((proxy.address() as AddressInfo).port, "127.0.0.1");
    socket.write(tunnel("api.exemplo.com:443"));
    await once(socket, "data");
    return socket;
  };
  const sockets = [await open(), await open()];
  assert.match(await ask(tunnel("api.exemplo.com:443")), /^HTTP\/1\.1 503/);
  await Promise.all(sockets.map((socket) => once(socket.end(), "close")));
  assert.match(await ask(tunnel("api.exemplo.com:443"), "oi"), /eco:oi$/);
});

test("a lista aceita subdomínios só com curinga e recusa entradas malformadas", () => {
  const allowed = createAllowList(["exemplo.com", "*.pacotes.org", " ", "Maiuscula.COM"]);
  for (const host of ["exemplo.com", "a.pacotes.org", "a.b.pacotes.org", "maiuscula.com"]) assert.equal(allowed(host), true, host);
  for (const host of ["a.exemplo.com", "pacotes.org", "xpacotes.org", ".pacotes.org", ""]) assert.equal(allowed(host), false, host);
  for (const entry of ["*", "*.com:443", "https://exemplo.com", "10.0.0.1", "exemplo"]) {
    assert.throws(() => createAllowList([entry]), /Domínio inválido/, entry);
  }
});
