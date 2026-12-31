import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import {
  applyEvent,
  type Block,
  type Conversation,
  type ConversationDetail,
  type ConversationPage,
  type LoginStarted,
  type Person as Colleague,
  type ProviderId,
  type ProviderStatus,
  type User,
} from "@lume/contracts";
import { startStack, until, type Person } from "./support.ts";

let stack: Awaited<ReturnType<typeof startStack>>;
before(async () => {
  stack = await startStack();
});
after(() => stack?.close());

const SESSION = "11111111-1111-4111-8111-111111111111";

async function connected(provider: ProviderId = "claude"): Promise<Person> {
  const person = await stack.person();
  await stack.connectAccount(person, provider);
  return person;
}
const start = (person: Person, text: string, provider: ProviderId = "claude", model: string | null = null) =>
  person.call<ConversationDetail>("POST", "/api/conversations", { provider, model, text }, 201);
const url = (id: string, rest = "") => `/api/conversations/${id}${rest}`;

/** Conversa já respondida. */
async function answered(person: Person, text: string, provider: ProviderId = "claude") {
  const { conversation } = await start(person, text, provider);
  return { id: conversation.id, ...(await stack.settled(person, conversation.id)) };
}
const pendingPermission = (person: Person, id: string) =>
  until(async () => (await person.call<ConversationDetail>("GET", url(id))).permissions[0], "pedido de permissão");

test("cada funcionário entra na própria conta do Claude Code com o código da página", async () => {
  const person = await stack.person();
  await person.refused("POST", "/api/conversations", { provider: "claude", model: null, text: "oi" }, 409, "provider_not_connected");
  await person.refused("POST", "/api/providers/claude/login/code", { code: "x" }, 409, "login_not_started");

  const socket = await stack.listen(person);
  const login = await person.call<LoginStarted>("POST", "/api/providers/claude/login", { method: "default" });
  assert.deepEqual(login, { url: "https://claude.ai/oauth/authorize?state=abc", userCode: null, needsCode: true });
  await person.call("POST", "/api/providers/claude/login/code", { code: "codigo-errado" });
  assert.equal((await socket.wait("login_finished")).error, "login_failed");

  await person.call("POST", "/api/providers/claude/login", { method: "sso" });
  await person.call("POST", "/api/providers/claude/login/code", { code: "codigo-bom" });
  await socket.wait("login_finished", (message) => message.error === null);
  const { account } = await socket.wait("account", (message) => message.account.connected);
  assert.equal(account.label, "pessoa@exemplo.com");

  const other = await stack.person();
  const list = await other.call<ProviderStatus[]>("GET", "/api/providers");
  assert.ok(list.every((provider) => !provider.account.connected), "a conta de um não aparece para o outro");

  await person.call("POST", "/api/providers/claude/logout");
  assert.equal(existsSync(join(stack.broker.home(person.user.id), "claude-account")), false);
  await person.refused("POST", "/api/conversations", { provider: "claude", model: null, text: "oi" }, 409, "provider_not_connected");

  const entries = await stack.asAdmin<{ entries: { action: string; detail: unknown }[] }>("GET", "/api/admin/audit");
  assert.ok(entries.entries.some((entry) => entry.action === "provider.connected"));
  assert.ok(!JSON.stringify(entries).includes("codigo-bom"), "o código de login não pode ser registrado");
  socket.close();
});

test("o login no Codex usa o código de dispositivo e avisa quando ele está desligado", async () => {
  const person = await stack.person();
  const socket = await stack.listen(person);
  const login = await person.call<LoginStarted>("POST", "/api/providers/codex/login", { method: "default" });
  assert.deepEqual(login, { url: "https://auth.openai.com/codex/device", userCode: "ABCD-1234", needsCode: false });
  await socket.wait("account", (message) => message.provider === "codex" && message.account.connected);

  await person.call("POST", "/api/providers/codex/logout");
  await writeFile(join(stack.broker.home(person.user.id), "device-disabled"), "");
  const { error } = await person.call<{ error: { code: string } }>("POST", "/api/providers/codex/login", { method: "default" }, 409);
  assert.equal(error.code, "device_code_disabled");
  socket.close();
});

test("um login cancelado não conecta a conta", async () => {
  const person = await stack.person();
  await person.call("POST", "/api/providers/claude/login", { method: "default" });
  await person.call("DELETE", "/api/providers/claude/login");
  await person.refused("POST", "/api/providers/claude/login/code", { code: "codigo-bom" }, 409, "login_not_started");
});

test("a resposta chega em tempo real e fica igual à gravada", async () => {
  for (const provider of ["claude", "codex"] as const) {
    const person = await connected(provider);
    const socket = await stack.listen(person);
    const { conversation } = await start(person, "olá\nsegunda linha", provider);
    assert.equal(conversation.title, "olá");
    const { answer, text } = await stack.settled(person, conversation.id);
    assert.match(text, /segunda linha/);
    assert.equal(answer.status, "completed");

    await socket.wait("message", (item) => item.message.id === answer.id && item.message.status === "completed");
    const events = socket.received.filter((item) => item.type === "event" && item.messageId === answer.id);
    assert.deepEqual(events.map((item) => item.type === "event" && item.seq), events.map((_, index) => index + 1));
    const blocks = events.reduce<Block[]>((all, item) => (item.type === "event" ? applyEvent(all, item.event) : all), []);
    assert.deepEqual(blocks, answer.blocks);
    socket.close();

    const { rows } = await stack.db.query("select input_tokens, output_tokens, finished_at from runs where id = $1", [answer.id]);
    assert.ok(Number(rows[0].input_tokens) > 0 && Number(rows[0].output_tokens) > 0 && rows[0].finished_at);
  }
});

test("continuar retoma a sessão; editar ramifica; gerar de novo guarda as duas versões", async () => {
  const person = await connected();
  const first = await answered(person, "primeira");
  const { id } = first;
  assert.equal(JSON.parse(first.text).resumed, null);

  const send = async (parentId: string | null, text: string) => {
    await person.call("POST", url(id, "/messages"), { parentId, text }, 201);
    return stack.settled(person, id);
  };
  const second = await send(first.answer.id, "segunda");
  assert.deepEqual(JSON.parse(second.text), { prompt: "segunda", resumed: SESSION, forked: false, model: null, at: false });

  const edited = await send(first.answer.id, "segunda editada");
  assert.deepEqual(JSON.parse(edited.text), { prompt: "segunda editada", resumed: SESSION, forked: true, model: null, at: true });
  assert.equal(edited.detail.messages.filter((message) => message.parentId === first.answer.id).length, 2);

  await person.call("POST", url(id, "/regenerate"), { messageId: edited.answer.id }, 201);
  const again = await stack.settled(person, id);
  assert.equal(again.answer.parentId, edited.answer.parentId);
  assert.notEqual(again.answer.id, edited.answer.id);

  const back = await person.call<Conversation>("PATCH", url(id), { activeLeafId: second.answer.id });
  assert.equal(back.activeLeafId, second.answer.id);
  await person.refused("POST", url(id, "/messages"), { parentId: second.answer.parentId, text: "x" }, 404, "not_found");
});

test("ramificar cria outra conversa que continua dali sem mexer na original", async () => {
  const person = await connected();
  const original = await answered(person, "base");
  const copy = await person.call<Conversation>("POST", url(original.id, "/branch"), { messageId: original.answer.id }, 201);
  const branch = await stack.settled(person, copy.id);
  assert.deepEqual(branch.detail.messages.map((message) => message.blocks), original.detail.messages.map((message) => message.blocks));

  await person.call("POST", url(copy.id, "/messages"), { parentId: branch.answer.id, text: "no ramo" }, 201);
  const next = await stack.settled(person, copy.id);
  assert.equal(JSON.parse(next.text).forked, true);
  assert.equal((await stack.settled(person, original.id)).detail.messages.length, 2);

  // As duas usam a mesma pasta, que só sai quando a última é excluída.
  const folder = join(stack.broker.home(person.user.id), "workspaces");
  await person.call("DELETE", url(original.id));
  assert.equal((await readdir(folder)).length, 1);
  await person.call("DELETE", url(copy.id));
  await until(async () => (await readdir(folder)).length === 0, "pasta apagada");
});

test("nenhuma ação roda sem autorização, e a decisão vale para o provider certo", async () => {
  for (const [provider, denied, allowed] of [
    ["claude", /não autorizou/, /"behavior":"allow"/],
    ["codex", /decline/, /accept/],
  ] as const) {
    const person = await connected(provider);
    const other = await connected(provider);
    for (const decision of ["deny", "allow"] as const) {
      const { conversation } = await start(person, "comando", provider);
      const permission = await pendingPermission(person, conversation.id);
      assert.equal(permission.request.kind, "command");
      assert.match(JSON.stringify(permission.request.input), /rm arquivo/);
      const target = url(conversation.id, `/permissions/${permission.id}`);
      await other.refused("POST", target, { decision: "allow" }, 404, "not_found");
      await person.call("POST", target, { decision });
      await person.refused("POST", target, { decision }, 404, "not_found");

      const { answer } = await stack.settled(person, conversation.id);
      const tool = answer.blocks.find((block) => block.type === "tool");
      assert.ok(tool?.type === "tool");
      assert.equal(tool.ok, decision === "allow");
      assert.match(tool.output, decision === "allow" ? allowed : denied);
    }
  }
  const { entries } = await stack.asAdmin<{ entries: { action: string }[] }>("GET", "/api/admin/audit");
  for (const action of ["agent.tool", "agent.permission", "agent.finished"]) {
    assert.ok(entries.some((entry) => entry.action === action), action);
  }
});

test("parar encerra a resposta, inclusive com uma permissão em aberto", async () => {
  const person = await connected();
  const { conversation } = await start(person, "espera");
  const { id } = conversation;
  await until(async () => (await person.call<ConversationDetail>("GET", url(id))).messages.at(-1)!.blocks.length, "texto parcial");
  await person.refused("POST", url(id, "/regenerate"), { messageId: conversation.activeLeafId! }, 409, "run_active");
  await person.call("POST", url(id, "/stop"));
  const { answer, text } = await stack.settled(person, id);
  assert.equal(answer.status, "stopped");
  assert.equal(text, "esperando");

  const asking = (await start(person, "comando")).conversation;
  await pendingPermission(person, asking.id);
  await person.call("POST", url(asking.id, "/stop"));
  assert.equal((await stack.settled(person, asking.id)).answer.status, "stopped");
});

test("há um limite de respostas simultâneas por pessoa", async () => {
  const person = await connected();
  const started = [];
  for (let index = 0; index < 4; index++) started.push((await start(person, "espera")).conversation.id);
  await person.refused("POST", "/api/conversations", { provider: "claude", model: null, text: "mais uma" }, 429, "too_many_runs");
  await Promise.all(started.map((id) => person.call("POST", url(id, "/stop"))));
  await Promise.all(started.map((id) => stack.settled(person, id)));
});

test("falhas do provider aparecem na resposta e uma conta expirada é desconectada", async () => {
  const claude = await connected();
  assert.equal((await answered(claude, "sem conta")).answer.error?.code, "not_connected");
  await claude.refused("POST", "/api/conversations", { provider: "claude", model: null, text: "oi" }, 409, "provider_not_connected");
  const refreshed = await claude.call<{ connected: boolean }>("POST", "/api/providers/claude/refresh");
  assert.equal(refreshed.connected, true);

  const codex = await connected("codex");
  assert.equal((await answered(codex, "sem limite", "codex")).answer.error?.code, "usage_limit");
});

test("renomear, fixar, arquivar e buscar", async () => {
  const person = await connected();
  const alpha = await answered(person, "relatório 100% pronto");
  const beta = await answered(person, "outra coisa");
  const list = async (query: string) =>
    (await person.call<ConversationPage>("GET", `/api/conversations?${query}`)).conversations.map((item) => item.id);

  assert.deepEqual(await list(""), [beta.id, alpha.id]);
  await person.call("PATCH", url(alpha.id), { pinned: true, title: "Fechamento" });
  assert.deepEqual(await list(""), [alpha.id, beta.id]);
  assert.deepEqual(await list("search=fechamento"), [alpha.id]);
  assert.deepEqual(await list(`search=${encodeURIComponent("100% p")}`), [alpha.id]);
  assert.deepEqual(await list(`search=${encodeURIComponent("%")}`), [alpha.id], "% é procurado como texto");
  await person.call("PATCH", url(beta.id), { archived: true });
  assert.deepEqual(await list(""), [alpha.id]);
  assert.deepEqual(await list("view=archived"), [beta.id]);
});

test("excluir apaga também a sessão guardada pelo provider", async () => {
  const claude = await connected();
  const { id } = await answered(claude, "apague");
  const projects = join(stack.broker.home(claude.user.id), ".claude/projects");
  const sessions = async () => (await readdir(projects, { recursive: true })).filter((name) => name.endsWith(".jsonl"));
  assert.equal((await sessions()).length, 1);
  await claude.call("DELETE", url(id));
  await until(async () => (await sessions()).length === 0, "sessão do Claude apagada");
  await claude.refused("GET", url(id), undefined, 404, "not_found");

  // Com o container parado, a limpeza acontece quando ele volta.
  const codex = await connected("codex");
  const other = await answered(codex, "apague", "codex");
  const home = stack.broker.home(codex.user.id);
  await stack.broker.stop(codex.user.id);
  await codex.call("DELETE", url(other.id));
  await codex.call("POST", "/api/providers/codex/refresh");
  await until(async () => (await readdir(join(home, "workspaces"))).length === 0, "pasta apagada ao religar");
  assert.match(await readFile(join(home, "codex-deleted"), "utf8"), /^thread-de-/);
});

test("compartilhar dá leitura só do ramo atual, e continuar cria uma cópia de quem recebeu", async () => {
  const owner = await connected();
  const reader = await connected();
  const stranger = await stack.person();
  const { id, answer } = await answered(owner, "pública");
  await owner.call("POST", url(id, "/regenerate"), { messageId: answer.id }, 201);
  const { answer: current } = await stack.settled(owner, id);
  await reader.refused("GET", url(id), undefined, 404, "not_found");

  const people = await owner.call<Colleague[]>("GET", "/api/people");
  assert.ok(people.some((item) => item.id === reader.user.id) && !people.some((item) => item.id === owner.user.id));
  await owner.call("PUT", url(id, "/shares"), { userIds: [reader.user.id] });
  assert.deepEqual(await owner.call("GET", url(id, "/shares")), [reader.user.id]);

  const seen = await reader.call<ConversationDetail>("GET", url(id));
  assert.ok(seen.conversation.sharedBy);
  assert.deepEqual(seen.messages.map((message) => message.id), [current.parentId, current.id]);
  const shared = await reader.call<ConversationPage>("GET", "/api/conversations?view=shared");
  assert.deepEqual(shared.conversations.map((item) => item.id), [id]);

  await reader.refused("PATCH", url(id), { title: "x" }, 403, "forbidden");
  await reader.refused("DELETE", url(id), undefined, 403, "forbidden");
  await reader.refused("POST", url(id, "/messages"), { parentId: current.id, text: "x" }, 403, "forbidden");
  await reader.refused("PUT", url(id, "/shares"), { userIds: [stranger.user.id] }, 403, "forbidden");
  await reader.refused("POST", url(id, "/branch"), { messageId: answer.id }, 404, "not_found");
  await stranger.refused("GET", url(id), undefined, 404, "not_found");
  await stranger.refused("POST", url(id, "/branch"), { messageId: current.id }, 404, "not_found");

  const mine = await reader.call<Conversation>("POST", url(id, "/branch"), { messageId: current.id }, 201);
  await reader.call("POST", url(mine.id, "/messages"), { parentId: mine.activeLeafId, text: "continue" }, 201);
  const { text } = await stack.settled(reader, mine.id);
  const { resumed, prompt } = JSON.parse(text);
  assert.equal(resumed, null, "a sessão do dono nunca é usada por outra pessoa");
  assert.match(prompt, /pública[\s\S]*continue/);

  await owner.call("PUT", url(id, "/shares"), { userIds: [] });
  await reader.refused("GET", url(id), undefined, 404, "not_found");
});

test("modelos, providers e funções são impostos no servidor", async () => {
  const person = await connected();
  const body = { provider: "claude", text: "oi" };
  await person.refused("POST", "/api/conversations", { ...body, model: "modelo-proibido" }, 400, "model_not_allowed");
  await person.refused("POST", "/api/conversations", { ...body, model: "--perigoso" }, 400, "invalid_request");
  const { conversation } = await start(person, "oi", "claude", "opus");
  assert.equal(JSON.parse((await stack.settled(person, conversation.id)).text).model, "opus");

  const settings = { enabled: true, models: ["sonnet"], defaultModel: "sonnet" };
  await stack.asAdmin("PUT", "/api/admin/providers/claude", settings);
  await person.refused("POST", url(conversation.id, "/messages"), { parentId: null, text: "oi" }, 400, "model_not_allowed");
  assert.equal(JSON.parse((await answered(person, "padrão")).text).model, "sonnet");
  await stack.asAdmin("PUT", "/api/admin/providers/claude", { ...settings, enabled: false });
  await person.refused("POST", "/api/conversations", { ...body, model: null }, 403, "provider_disabled");
  await stack.asAdmin("PUT", "/api/admin/providers/claude", { enabled: true, models: ["opus", "sonnet", "haiku"], defaultModel: null });

  await stack.asAdmin<User>("PATCH", `/api/admin/users/${person.user.id}`, { features: ["codex"] });
  await person.refused("POST", "/api/conversations", { ...body, model: null }, 403, "feature_disabled");
  await person.refused("GET", "/api/people", undefined, 403, "feature_disabled");
  assert.deepEqual((await person.call<ProviderStatus[]>("GET", "/api/providers")).map((item) => item.id), ["codex"]);
});

test("a sessão do painel não conversa e a do app não muda as configurações", async () => {
  const person = await stack.person();
  await stack.asAdmin("GET", "/api/conversations", undefined, 403);
  await stack.asAdmin("GET", "/api/providers", undefined, 403);
  await person.refused("GET", "/api/admin/providers", undefined, 403, "forbidden");
});

test("desativar uma pessoa interrompe tudo na hora, e excluir apaga os arquivos dela", async () => {
  const person = await connected();
  const socket = await stack.listen(person);
  const { conversation } = await start(person, "espera");
  await socket.wait("event");
  await stack.asAdmin("PATCH", `/api/admin/users/${person.user.id}`, { active: false });
  await until(() => !stack.broker.process(person.user.id), "container parado");
  const { rows } = await stack.db.query("select status from messages where id = $1", [conversation.activeLeafId]);
  assert.equal(rows[0].status, "stopped");
  await until(() => socket.closed() === 4401, "WebSocket encerrado");

  const home = stack.broker.home(person.user.id);
  assert.ok(existsSync(home));
  await stack.asAdmin("DELETE", `/api/admin/users/${person.user.id}`, undefined, 204);
  assert.equal(existsSync(home), false);
  assert.equal((await stack.db.query("select 1 from conversations where id = $1", [conversation.id])).rowCount, 0);
});

test("o WebSocket exige uma sessão válida e recusa outras origens", async () => {
  const address = `${stack.url.replace("http", "ws")}/api/ws`;
  const closeCode = (token: string, origin: string) =>
    new Promise<number>((resolve) => {
      const socket = new WebSocket(address, { headers: { origin } });
      socket.on("open", () => socket.send(JSON.stringify({ type: "auth", token })));
      socket.on("close", resolve);
    });
  const person = await stack.person();
  assert.equal(await closeCode("invalido", "tauri://localhost"), 4401);
  assert.equal(await closeCode(person.token, "https://site-malicioso.com"), 1008);
});

test("se o container cai, a resposta é encerrada e a próxima o religa", async () => {
  const person = await connected();
  const { conversation } = await start(person, "espera");
  await until(async () => (await person.call<ConversationDetail>("GET", url(conversation.id))).messages.at(-1)!.blocks.length, "texto");
  await stack.broker.stop(person.user.id);
  const { answer } = await stack.settled(person, conversation.id);
  assert.deepEqual([answer.status, answer.error?.code], ["failed", "interrupted"]);
  assert.equal((await answered(person, "de novo")).answer.status, "completed");
});

test("reiniciar a API encerra o que ficou pela metade e as conversas continuam", async () => {
  const person = await connected();
  const done = await answered(person, "antes");
  const { conversation } = await start(person, "espera");
  await stack.app.close();
  // Como se a API tivesse caído sem conseguir gravar o fim.
  await stack.db.query("update messages set status = 'running', error = null where id = $1", [conversation.activeLeafId]);
  await stack.restart();
  const { answer } = await stack.settled(person, conversation.id);
  assert.deepEqual([answer.status, answer.error?.code], ["failed", "interrupted"]);
  await person.call("POST", url(done.id, "/messages"), { parentId: done.answer.id, text: "depois" }, 201);
  assert.equal(JSON.parse((await stack.settled(person, done.id)).text).resumed, SESSION);
});
