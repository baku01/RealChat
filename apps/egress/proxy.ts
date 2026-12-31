// Única saída de rede dos containers: túneis HTTPS (CONNECT) para uma lista de domínios.
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";

/** Endereços que não são da internet pública; um domínio permitido não pode levar à rede interna. */
const INTERNAL = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) INTERNAL.addSubnet(address, prefix, "ipv4");
/** Em IPv6 vale o contrário: só o espaço global (2000::/3) é público. */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
/** Faixas globais que embutem um IPv4 ou são de documentação. */
const SPECIAL_V6 = new BlockList();
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16]] as const) {
  SPECIAL_V6.addSubnet(address, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !INTERNAL.check(address, "ipv4");
  return isIP(address) === 6 && GLOBAL_V6.check(address, "ipv6") && !SPECIAL_V6.check(address, "ipv6");
}

/** `exemplo.com` libera só esse nome; `*.exemplo.com`, só os subdomínios. */
export function createAllowList(entries: string[]): (host: string) => boolean {
  const names = entries.map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  for (const name of names) {
    if (!/^(\*\.)?([a-z0-9-]+\.)+[a-z0-9-]+$/.test(name) || isIP(name)) throw new Error(`Domínio inválido: ${name}`);
  }
  const exact = new Set(names.filter((name) => !name.startsWith("*.")));
  const suffixes = names.filter((name) => name.startsWith("*.")).map((name) => name.slice(1));
  return (host) => exact.has(host) || suffixes.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

export interface ProxyOptions {
  allowed: (host: string) => boolean;
  /** Trocados só nos testes, que não podem depender da internet. */
  resolve?: (host: string) => Promise<string[]>;
  port?: number;
  maxTunnels?: number;
  onRefused?: (host: string) => void;
}

const publicAddresses = async (host: string): Promise<string[]> =>
  (await dnsLookup(host, { all: true })).map((entry) => entry.address).filter(isPublicAddress);

function open(address: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port });
    socket.setTimeout(10_000, () => socket.destroy(new Error("tempo esgotado")));
    socket.once("error", reject).once("connect", () => {
      socket.setTimeout(0);
      socket.off("error", reject);
      resolve(socket);
    });
  });
}

export function createProxy(options: ProxyOptions): Server {
  const { allowed, resolve = publicAddresses, port = 443, maxTunnels = 200, onRefused } = options;
  let tunnels = 0;

  const server = createServer((_request, response) => response.writeHead(405).end());
  server.on("connect", (request, client: Socket, head: Buffer) => {
    let upstream: Socket | null = null;
    client.on("error", () => client.destroy());
    client.once("close", () => upstream?.destroy());
    const refuse = (status: string) => client.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);

    const [, host = "", requested] = /^([a-z0-9.-]+):(\d+)$/.exec((request.url ?? "").toLowerCase()) ?? [];
    if (Number(requested) !== 443 || !allowed(host)) {
      onRefused?.(host || "endereço inválido");
      return refuse("403 Forbidden");
    }
    if (tunnels >= maxTunnels) return refuse("503 Service Unavailable");
    tunnels++;
    client.once("close", () => tunnels--);

    void (async () => {
      // Conecta no endereço que foi conferido, para que uma segunda resposta do DNS não mude o destino.
      for (const address of await resolve(host).catch(() => [])) {
        upstream = await open(address, port).catch(() => null);
        if (upstream) break;
      }
      if (!upstream) return refuse("502 Bad Gateway");
      if (client.destroyed) return upstream.destroy();
      const target = upstream;
      target.on("error", () => client.destroy()).once("close", () => client.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) target.write(head);
      client.pipe(target).pipe(client);
    })();
  });
  return server;
}
