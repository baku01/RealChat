import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createClaude,
  createCodex,
  ProviderError,
  type Decision,
  type PermissionRequest,
  type Provider,
  type Turn,
  type TurnEvent,
} from "@lume/agent";
import { findSignInUrl } from "../apps/agent/claude.ts";

const fake = (name: string) => fileURLToPath(new URL(`./fakes/${name}.mjs`, import.meta.url));
const saved = { ...process.env };
let home: string;

before(() => {
  // O runner não pode repassar estas variáveis; os CLIs falsos encerram com erro se as virem.
  process.env.ANTHROPIC_API_KEY = "nao-deve-passar";
  process.env.OPENAI_API_KEY = "nao-deve-passar";
});
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "lume-"));
  process.env.HOME = home;
});
after(() => {
  process.env = saved;
});

const never = () => new AbortController().signal;
const withCode = (code: string) => (error: unknown) => error instanceof ProviderError && error.code === code;

async function run(
  provider: Provider,
  turn: Partial<Turn>,
  options: { decision?: Decision; signal?: AbortSignal; onEvent?: (event: TurnEvent) => void } = {},
) {
  const events: TurnEvent[] = [];
  const requests: PermissionRequest[] = [];
  const result = await provider.run(
    { prompt: "oi", history: [], session: null, fork: false, model: null, instructions: null, cwd: home, ...turn },
    {
      signal: options.signal ?? never(),
      emit(event) {
        events.push(event);
        options.onEvent?.(event);
      },
      async ask(request) {
        requests.push(request);
        // Sem decisão, a pergunta fica aberta como se ninguém respondesse.
        return options.decision ?? new Promise(() => {});
      },
    },
  );
  const text = events.flatMap((event) => (event.type === "text" ? [event.delta] : [])).join("");
  return { result, events, requests, text };
}

async function login(provider: Provider): Promise<void> {
  const flow = await provider.startLogin({ method: "default", signal: never() });
  flow.submitCode?.("codigo-bom");
  await flow.done;
}

test("só links de login da Anthropic são aceitos", () => {
  assert.equal(findSignInUrl("veja https://claude.ai/oauth?x=1 \n"), "https://claude.ai/oauth?x=1");
  assert.equal(findSignInUrl("https://claude.ai.golpe.com/x \n"), null);
  assert.equal(findSignInUrl("https://u:p@claude.ai/x \n"), null);
  assert.equal(findSignInUrl("https://claude.ai/ainda-chegando"), null);
});

test("programa ausente vira um erro claro", async () => {
  await assert.rejects(createCodex({ binary: "/nao/existe" }).account(), withCode("not_installed"));
  await assert.rejects(createClaude({ binary: "/nao/existe" }).account(), withCode("not_installed"));
});

for (const id of ["claude", "codex"] as const) {
  const provider = id === "claude" ? createClaude({ binary: fake(id) }) : createCodex({ binary: fake(id) });

  describe(id, () => {
    test("entra, informa a conta e sai", async () => {
      assert.deepEqual(await provider.account(), { connected: false, label: null });
      await login(provider);
      assert.deepEqual(await provider.account(), { connected: true, label: "pessoa@exemplo.com" });
      await provider.logout();
      assert.equal((await provider.account()).connected, false);
    });

    test("pede autorização e repassa a decisão", async () => {
      await login(provider);
      const allowed = await run(provider, { prompt: "comando" }, { decision: "allow" });
      assert.equal(allowed.result.status, "completed");
      assert.equal(allowed.requests.length, 1);
      assert.equal(allowed.requests[0]!.kind, "command");
      assert.equal((allowed.requests[0]!.input as { command: string }).command, "rm arquivo");
      const outcome = (events: TurnEvent[]) => events.find((event) => event.type === "tool_finished");
      assert.equal(outcome(allowed.events)?.ok, true);
      assert.equal(allowed.events.filter((event) => event.type === "tool_started").length, 1);

      const denied = await run(provider, { prompt: "comando" }, { decision: "deny" });
      assert.equal(outcome(denied.events)?.ok, false);

      const forTurn = await run(provider, { prompt: "comando" }, { decision: "allow_turn" });
      // A liberação nunca pode ser gravada nas configurações do usuário.
      assert.match(outcome(forTurn.events)!.output, id === "claude" ? /"destination":"session"/ : /acceptForSession/);
    });

    test("continua, ramifica e refaz uma sessão perdida com o histórico", async () => {
      await login(provider);
      const first = await run(provider, {});
      assert.ok(first.result.session);
      const session = JSON.parse(JSON.stringify(first.result.session));

      const next = await run(provider, { session });
      const fork = await run(provider, { session, fork: true });
      if (id === "claude") {
        assert.match(next.text, /"forked":false/);
        assert.match(fork.text, /"forked":true.*"at":true/);
      } else {
        assert.match(next.text, /thread\/resume/);
        assert.match(fork.text, /thread\/fork","lastTurnId":"turno-novo"/);
      }

      const lost =
        id === "claude" ? { ...session, session: "99999999-9999-4999-8999-999999999999" } : { ...session, thread: "perdida" };
      const history = [{ role: "user" as const, text: "mensagem antiga" }];
      const rebuilt = await run(provider, { session: lost, history });
      assert.equal(rebuilt.result.status, "completed");
      assert.match(rebuilt.text, /mensagem antiga/);
      assert.doesNotMatch(next.text, /mensagem antiga/);
    });

    test("conta só os tokens da resposta atual", async () => {
      await login(provider);
      const expected =
        id === "claude" ? { input: 15, cached: 100, output: 7 } : { input: 70 + 20, cached: 20 + 20, output: 10 + 10 };
      const first = await run(provider, {});
      assert.deepEqual(first.result.usage, expected);
      const second = await run(provider, { session: first.result.session });
      assert.deepEqual(second.result.usage, expected);
      const fork = await run(provider, { session: first.result.session, fork: true });
      assert.deepEqual(fork.result.usage, expected);
    });

    test("para durante o texto e durante uma pergunta sem resposta", async () => {
      await login(provider);
      const writing = new AbortController();
      const stopped = await run(
        provider,
        { prompt: "espera" },
        { signal: writing.signal, onEvent: () => writing.abort() },
      );
      assert.equal(stopped.result.status, "stopped");
      assert.match(stopped.text, /^esp/);

      const asking = new AbortController();
      setTimeout(() => asking.abort(), 1_000);
      const { result } = await run(provider, { prompt: "comando" }, { signal: asking.signal });
      assert.equal(result.status, "stopped");
    });
  });
}

test("claude: código recusado ou mal colado", async () => {
  const claude = createClaude({ binary: fake("claude") });
  const flow = await claude.startLogin({ method: "sso", signal: never() });
  assert.equal(flow.url, "https://claude.ai/oauth/authorize?state=abc");
  assert.throws(() => flow.submitCode!("tem espaço"), withCode("invalid_code"));
  flow.submitCode!("codigo-ruim");
  assert.throws(() => flow.submitCode!("codigo-bom"), withCode("invalid_code"));
  await assert.rejects(flow.done, withCode("login_failed"));
});

test("claude: cancelar encerra o login", async () => {
  const cancel = new AbortController();
  const flow = await createClaude({ binary: fake("claude") }).startLogin({ method: "default", signal: cancel.signal });
  cancel.abort();
  await assert.rejects(flow.done, withCode("login_failed"));
});

test("claude: conta desconectada", async () => {
  const { result, text } = await run(createClaude({ binary: fake("claude") }), { prompt: "sem conta" });
  assert.equal(result.status, "failed");
  assert.equal(result.error?.code, "not_connected");
  assert.equal(text, "");
});

test("codex: conta desconectada, código de dispositivo desligado e limite do plano", async () => {
  const codex = createCodex({ binary: fake("codex") });
  assert.equal((await run(codex, {})).result.error?.code, "not_connected");

  await writeFile(join(home, "device-disabled"), "");
  await assert.rejects(login(codex), withCode("device_code_disabled"));
  await rm(join(home, "device-disabled"));

  await login(codex);
  const limited = await run(codex, { prompt: "sem limite" });
  assert.deepEqual(limited.result.error, { code: "usage_limit", message: "Limite do plano atingido" });
});

// Com os programas originais e sem conta: confirma que o protocolo que usamos é o que eles falam.
describe("programas originais", { skip: !process.env.LUME_REAL_CLIS && "defina LUME_REAL_CLIS=1" }, () => {
  test("claude mostra o link de login e recusa conversar sem conta", async () => {
    const claude = createClaude();
    assert.equal((await claude.account()).connected, false);
    const cancel = new AbortController();
    const flow = await claude.startLogin({ method: "default", signal: cancel.signal });
    assert.match(flow.url, /^https:\/\//);
    cancel.abort();
    await assert.rejects(flow.done, withCode("login_failed"));
    const { result } = await run(claude, {});
    assert.equal(result.error?.code, "not_connected", JSON.stringify(result));
  });

  test("codex responde ao app-server sem conta", async () => {
    const codex = createCodex();
    assert.equal((await codex.account()).connected, false);
    assert.equal((await run(codex, {})).result.error?.code, "not_connected");
  });
});
