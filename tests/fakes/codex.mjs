// Imita o `codex app-server`: JSON-RPC em linhas, sem o campo `jsonrpc`.
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.OPENAI_API_KEY || process.argv[2] !== "app-server") process.exit(9);

const account = `${process.env.HOME}/codex-account`;
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });
const waiting = new Map();
let ready = false;
let opened = null;

function tokens(threadId, turnId, total, last) {
  const usage = (value) => ({
    totalTokens: value, inputTokens: value - 10, cachedInputTokens: 20, outputTokens: 10,
    cacheWriteInputTokens: 0, reasoningOutputTokens: 0,
  });
  notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: usage(total), last: usage(last) } });
}

async function runTurn({ threadId, input, sandboxPolicy }) {
  const turnId = "turno-novo";
  const scope = { threadId, turnId };
  const prompt = input[0].text;
  const end = (status, error = null) => notify("turn/completed", { threadId, turn: { id: turnId, status, error } });
  if (prompt === "espera") {
    notify("item/agentMessage/delta", { ...scope, itemId: "m0", delta: "esperando" });
    await new Promise((resolve) => waiting.set("interromper", resolve));
    return end("interrupted");
  }
  if (prompt === "sem limite") {
    return end("failed", { message: "Limite do plano atingido", codexErrorInfo: "usageLimitExceeded" });
  }
  if (prompt === "comando") {
    const item = { type: "commandExecution", id: "c1", command: "rm arquivo", cwd: "/w", status: "inProgress" };
    notify("item/started", { ...scope, item });
    const { decision } = await new Promise((resolve) => {
      waiting.set("aprovar", resolve);
      const params = { ...scope, itemId: "c1", command: item.command, cwd: item.cwd, reason: "apaga um arquivo" };
      send({ id: "aprovar", method: "item/commandExecution/requestApproval", params });
    });
    const status = decision === "decline" ? "declined" : "completed";
    notify("item/completed", { ...scope, item: { ...item, status, aggregatedOutput: decision } });
  }
  const text = JSON.stringify({ prompt, opened, sandbox: sandboxPolicy.type });
  notify("item/agentMessage/delta", { ...scope, itemId: "m1", delta: text });
  notify("item/completed", { ...scope, item: { type: "agentMessage", id: "m1", text } });
  notify("item/completed", { ...scope, item: { type: "agentMessage", id: "m2", text: "sem fluxo" } });
  tokens(threadId, turnId, 500, 100);
  tokens(threadId, turnId, 500, 100);
  tokens("subagente", "outro-turno", 50, 50);
  end("completed");
}

function handle(method, params) {
  switch (method) {
    case "account/read":
      return { account: existsSync(account) ? { type: "chatgpt", email: "pessoa@exemplo.com", planType: "team" } : null };
    case "account/login/start":
      if (params.type !== "chatgptDeviceCode") throw new Error("método inesperado");
      if (existsSync(`${process.env.HOME}/device-disabled`)) throw new Error("device code login is not enabled");
      writeFileSync(account, "");
      // De propósito antes da resposta: o Codex não garante a ordem.
      notify("account/login/completed", { loginId: "l1", success: true, error: null });
      return { type: "chatgptDeviceCode", loginId: "l1", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" };
    case "account/logout":
      rmSync(account, { force: true });
      return {};
    case "thread/start":
    case "thread/resume":
    case "thread/fork": {
      if (params.approvalPolicy !== "untrusted") throw new Error("aprovação desligada");
      if (params.threadId === "perdida") throw new Error("no rollout found for thread id perdida");
      opened = { method, lastTurnId: params.lastTurnId ?? null };
      const id = method === "thread/resume" ? params.threadId : "thread-nova";
      if (params.threadId) tokens(id, "turno-antigo", 400, 400);
      return { thread: { id } };
    }
    case "thread/list":
      return { data: params.archived || !params.cwd ? [] : [{ id: `thread-de-${params.cwd}` }], nextCursor: null };
    case "thread/delete":
      appendFileSync(`${process.env.HOME}/codex-deleted`, `${params.threadId}\n`);
      return {};
    case "turn/start":
      setImmediate(() => void runTurn(params));
      return { turn: { id: "turno-novo" } };
    case "turn/interrupt":
      waiting.get("interromper")?.();
      return {};
    default:
      throw new Error(`método desconhecido: ${method}`);
  }
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === undefined) return waiting.get(id)?.(result);
    if (method === "initialize") return send({ id, result: {} });
    if (method === "initialized") return void (ready = true);
    try {
      if (!ready) throw new Error("Not initialized");
      send({ id, result: handle(method, params) });
    } catch (error) {
      send({ id, error: { code: -32600, message: error.message } });
    }
  })
  .on("close", () => process.exit(0));
