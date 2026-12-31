// Imita o protocolo do Claude Code: `auth` e a troca de JSON em linhas usada pelo Agent SDK.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

// Uma chave da empresa jamais pode chegar ao CLI.
if (process.env.ANTHROPIC_API_KEY) process.exit(9);

const account = `${process.env.HOME}/claude-account`;
const args = process.argv.slice(2);
const lines = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

if (args[0] === "auth") {
  if (args[1] === "status") {
    const loggedIn = existsSync(account);
    console.log(JSON.stringify({ loggedIn, ...(loggedIn ? { email: "pessoa@exemplo.com" } : {}) }));
    process.exit(0);
  }
  if (args[1] === "logout") {
    rmSync(account, { force: true });
    process.exit(0);
  }
  if (process.env.BROWSER !== "true" || !["--claudeai", "--sso"].includes(args[2])) process.exit(8);
  console.log("Ajuda: https://exemplo.com/ajuda");
  console.log("If the browser didn't open, visit: \u001b[4mhttps://claude.ai/oauth/authorize?state=abc\u001b[24m");
  const { value: code } = await lines[Symbol.asyncIterator]().next();
  if (code !== "codigo-bom") process.exit(1);
  writeFileSync(account, "");
  process.exit(0);
}

// O SDK passa estas opções como `--opção=valor`.
const flag = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
const resumed = flag("--resume");
const forked = args.includes("--fork-session");
const session_id = resumed && !forked ? resumed : "11111111-1111-4111-8111-111111111111";
const usage = { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 };
// Uma sessão retomada volta com o consumo que já tinha.
const before = resumed ? 1 : 0;
const modelUsage = {
  "modelo-teste": {
    inputTokens: 10 * (before + 1),
    cacheCreationInputTokens: 5 * (before + 1),
    cacheReadInputTokens: 100 * (before + 1),
    outputTokens: 7 * (before + 1),
    webSearchRequests: 0,
    costUSD: 0,
    contextWindow: 1,
    maxOutputTokens: 1,
  },
};
const base = { session_id, parent_tool_use_id: null };
const waiting = new Map();
let counter = 0;
const uuid = () => `22222222-2222-4222-8222-${String(++counter).padStart(12, "0")}`;

function finish(fields) {
  send({
    type: "result", duration_ms: 1, duration_api_ms: 1, num_turns: 1, stop_reason: null, total_cost_usd: 0,
    usage, modelUsage, permission_denials: [], uuid: uuid(), session_id, ...fields,
  });
}
const succeed = () => finish({ subtype: "success", is_error: false, result: "ok" });

function say(text) {
  const id = `msg_${++counter}`;
  const stream = (event) => send({ type: "stream_event", event, uuid: uuid(), ...base });
  stream({ type: "message_start", message: { id } });
  for (const part of [text.slice(0, 3), text.slice(3)]) {
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } });
  }
  send({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text }] }, uuid: uuid(), ...base });
}

/** O CLI guarda cada sessão em ~/.claude/projects, numa pasta com o nome do diretório de trabalho. */
function saveSession(prompt) {
  const folder = `${process.env.HOME}/.claude/projects/${process.cwd().replace(/[^a-zA-Z0-9]/g, "-")}`;
  mkdirSync(folder, { recursive: true });
  const line = {
    type: "user", uuid: uuid(), parentUuid: null, sessionId: session_id, cwd: process.cwd(), isSidechain: false,
    timestamp: new Date().toISOString(), version: "0", message: { role: "user", content: prompt },
  };
  writeFileSync(`${folder}/${session_id}.jsonl`, `${JSON.stringify(line)}\n`);
}

async function respond(prompt) {
  saveSession(prompt);
  send({ type: "system", subtype: "init", session_id, uuid: uuid(), tools: [], model: "modelo-teste" });
  if (resumed === "99999999-9999-4999-8999-999999999999") {
    const errors = [`No conversation found with session ID: ${resumed}`];
    return finish({ subtype: "error_during_execution", is_error: true, errors });
  }
  if (prompt === "sem conta") {
    const content = [{ type: "text", text: "Not logged in" }];
    send({ type: "assistant", error: "authentication_failed", message: { id: "x", content }, uuid: uuid(), ...base });
    return finish({ subtype: "success", is_error: true, result: "Not logged in" });
  }
  if (prompt === "espera") return say("esperando");
  if (prompt === "comando") {
    const input = { command: "rm arquivo" };
    const tool = { type: "tool_use", id: "toolu_1", name: "Bash", input };
    send({ type: "assistant", message: { id: "msg_t", content: [tool] }, uuid: uuid(), ...base });
    const answer = await new Promise((resolve) => {
      waiting.set("permissao", resolve);
      const suggestion = {
        type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm:*" }], behavior: "allow",
        destination: "localSettings",
      };
      send({
        type: "control_request",
        request_id: "permissao",
        request: {
          subtype: "can_use_tool", tool_name: "Bash", input, tool_use_id: "toolu_1",
          permission_suggestions: [suggestion],
        },
      });
    });
    const allowed = answer.behavior === "allow";
    const result = { type: "tool_result", tool_use_id: "toolu_1", is_error: !allowed, content: JSON.stringify(answer) };
    send({ type: "user", message: { role: "user", content: [result] }, uuid: uuid(), ...base });
  }
  if (prompt.includes("exemplo formatado")) {
    say(
      "## Resumo\n\nTexto com **negrito**, `código` e a fórmula $E = mc^2$.\n\n" +
        "| Item | Valor |\n| - | - |\n| Um | 1 |\n\n```ts\nconst soma = (a: number, b: number) => a + b;\n```\n\n" +
        "![rastreador](https://exemplo.com/pixel.png) e [um link](https://exemplo.com/pagina)",
    );
    return succeed();
  }
  say(JSON.stringify({ prompt, resumed, forked, model: flag("--model"), at: flag("--resume-session-at") !== null }));
  succeed();
}

lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_response") {
    waiting.get(message.response.request_id)?.(message.response.response);
  } else if (message.type === "control_request") {
    const { subtype } = message.request;
    const response =
      subtype === "initialize"
        ? { commands: [], agents: [], output_style: "default", available_output_styles: [], models: [], account: {} }
        : {};
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
    if (subtype === "interrupt") finish({ subtype: "error_during_execution", is_error: true, errors: [] });
  } else if (message.type === "user") {
    const { content } = message.message;
    void respond(typeof content === "string" ? content : content[0].text);
  }
});
lines.on("close", () => process.exit(0));
