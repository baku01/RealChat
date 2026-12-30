/** Uso direto dos providers pelo terminal, para conferir o login e uma conversa sem o app. */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { createProviders, ProviderError, type Decision, type ProviderId } from "./index.ts";

const USAGE = `Uso: node apps/agent/cli.ts <claude|codex> <comando>

  status                 mostra se há conta conectada
  login [--sso]          entra com a sua conta (no Claude, --sso usa o login da organização)
  logout                 sai da conta
  ask "pergunta"         conversa uma vez na pasta atual [--model nome]`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { sso: { type: "boolean", default: false }, model: { type: "string" } },
});
const [id, command, prompt] = positionals;
if ((id !== "claude" && id !== "codex") || !command) {
  console.error(USAGE);
  process.exit(2);
}

const provider = createProviders()[id satisfies ProviderId];
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const stopping = new AbortController();
terminal.on("SIGINT", () => stopping.abort());

try {
  if (command === "status") {
    const account = await provider.account();
    console.log(account.connected ? `Conectado${account.label ? ` como ${account.label}` : ""}` : "Não conectado");
  } else if (command === "login") {
    const flow = await provider.startLogin({ method: values.sso ? "sso" : "default", signal: stopping.signal });
    console.log(`Abra no navegador: ${flow.url}`);
    if (flow.userCode) console.log(`Digite na página o código: ${flow.userCode}`);
    if (flow.submitCode) flow.submitCode(await terminal.question("Cole o código mostrado na página: "));
    await flow.done;
    console.log("Conta conectada.");
  } else if (command === "logout") {
    await provider.logout();
    console.log("Conta desconectada.");
  } else if (command === "ask" && prompt) {
    const result = await provider.run(
      {
        prompt,
        history: [],
        session: null,
        fork: false,
        model: values.model ?? null,
        instructions: null,
        cwd: process.cwd(),
      },
      {
        signal: stopping.signal,
        emit(event) {
          if (event.type === "text") process.stdout.write(event.delta);
          if (event.type === "tool_started") console.log(`\n[${event.name}] ${JSON.stringify(event.input)}`);
        },
        async ask(request): Promise<Decision> {
          console.log(`\nPermitir ${request.name}? ${JSON.stringify(request.input)}`);
          return (await terminal.question("[s/N] ")).trim().toLowerCase() === "s" ? "allow" : "deny";
        },
      },
    );
    const { input, cached, output } = result.usage;
    console.log(`\n(${result.status}; tokens: ${input} de entrada, ${cached} em cache, ${output} de saída)`);
    if (result.error) throw new ProviderError(result.error.code, result.error.message);
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof ProviderError ? `${error.code}: ${error.message}` : error);
  process.exitCode = 1;
} finally {
  terminal.close();
}
