import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { applyEvent, blocksText, LoginStarted, type Block, type Message, type TurnEvent } from "@lume/contracts";
import { createPeer, RpcError } from "@lume/contracts/rpc";
import { newestLeaf, pathTo } from "../apps/desktop/src/tree.ts";

test("os eventos montam a resposta na ordem, com cada ferramenta no lugar dela", () => {
  const events: TurnEvent[] = [
    { type: "reasoning", id: "a", delta: "penso" },
    { type: "text", id: "a", delta: "Vou " },
    { type: "text", id: "a", delta: "ler." },
    { type: "tool_started", id: "t", parentId: null, kind: "read", name: "Read", input: { path: "x" } },
    { type: "text", id: "b", delta: "Pronto." },
    { type: "tool_finished", id: "t", ok: true, output: "conteúdo" },
    { type: "tool_finished", id: "desconhecida", ok: true, output: "" },
  ];
  const blocks = events.reduce<Block[]>(applyEvent, []);
  assert.deepEqual(blocks.map((block) => block.type), ["reasoning", "text", "tool", "text"]);
  assert.deepEqual(blocks[2], { type: "tool", id: "t", parentId: null, kind: "read", name: "Read", input: { path: "x" }, ok: true, output: "conteúdo" });
  assert.equal(blocksText(blocks), "Vou ler.\n\nPronto.");
});

test("só páginas oficiais de login chegam ao app", () => {
  const valid = (url: string) => LoginStarted.safeParse({ url, userCode: null, needsCode: true }).success;
  for (const url of ["https://claude.ai/oauth", "https://auth.openai.com/codex/device", "https://platform.claude.com/x"]) {
    assert.equal(valid(url), true, url);
  }
  for (const url of [
    "http://claude.ai/oauth", "https://claude.ai.golpe.com/", "https://xclaude.ai/", "https://a@claude.ai/",
    "https://claude.ai:8443/", "javascript:alert(1)", "file:///etc/passwd",
  ]) assert.equal(valid(url), false, url);
});

test("o RPC aguenta textos com separadores Unicode, erros e queda da conexão", async () => {
  const [toServer, toClient] = [new PassThrough(), new PassThrough()];
  const notes: unknown[] = [];
  createPeer(toServer, toClient, {
    notification: (method, params) => void notes.push([method, params]),
    async request(method, params) {
      if (method === "eco") return params;
      if (method === "falha") throw new Error("código");
      return undefined;
    },
  });
  const client = createPeer(toClient, toServer, { notification() {}, request: async () => undefined });
  const text = "a\u2028b\u2029c\nç";
  assert.deepEqual(await client.request("eco", { text }), { text });
  await assert.rejects(client.request("falha"), (error) => error instanceof RpcError && error.message === "código");
  await assert.rejects(client.request("outro"), RpcError);
  toServer.write("isto não é JSON\nnull\n");
  client.notify("aviso", 1);
  await client.request("eco", 1);
  assert.deepEqual(notes, [["aviso", 1]]);

  const waiting = client.request("eco", 2);
  client.fail(new Error("caiu"));
  await assert.rejects(waiting, /caiu/);
  await assert.rejects(client.request("eco", 3), /caiu/);
});

test("a tela mostra um caminho da árvore e as versões de cada mensagem", () => {
  const message = (id: string, parentId: string | null, minute: number): Message => ({
    id, parentId, conversationId: "c", role: "user", blocks: [], status: "completed", error: null, seq: 0,
    createdAt: new Date(minute * 60_000).toISOString(),
  });
  const messages = [message("p", null, 0), message("r1", "p", 1), message("r2", "p", 2), message("q", "r1", 3), message("s", "q", 4)];
  const path = pathTo(messages, "s");
  assert.deepEqual(path.map((step) => step.message.id), ["p", "r1", "q", "s"]);
  assert.deepEqual(path[1]!.versions.map((item) => item.id), ["r1", "r2"]);
  assert.equal(newestLeaf(messages, "r1"), "s");
  assert.equal(newestLeaf(messages, "p"), "r2");
  assert.deepEqual(pathTo(messages, null), []);
});
