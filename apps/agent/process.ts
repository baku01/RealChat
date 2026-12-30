import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { ProviderError } from "./provider.ts";

/** Um script `.js`, `.mjs` ou `.ts` é executado com o próprio Node; qualquer outro arquivo, direto. */
export interface Command {
  file: string;
  args: string[];
}

export const toCommand = (path: string): Command =>
  /\.[cm]?[jt]s$/.test(path) ? { file: process.execPath, args: [path] } : { file: path, args: [] };

/**
 * Só estas variáveis chegam aos CLIs. Assim uma chave de API definida no servidor nunca substitui
 * o login do funcionário, nem fica visível para os comandos que o agente executa.
 */
const PASSED_VARIABLES = [
  "PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TZ", "TMPDIR", "TERM",
  "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
];

export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSED_VARIABLES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}

export function start(
  command: Command,
  args: string[],
  options: { env: Record<string, string>; cwd?: string },
): ChildProcessWithoutNullStreams {
  const child = spawn(command.file, [...command.args, ...args], { ...options, stdio: "pipe" });
  // Escrever num processo que acabou de sair não pode derrubar o runner; a saída é tratada em `exit`.
  child.stdin.on("error", () => {});
  return child;
}

/** Código de saída, ou erro se o programa não existir. Um processo morto por sinal devolve `null`. */
export function exited(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(new ProviderError(error.code === "ENOENT" ? "not_installed" : "failed", error.message)),
    );
    child.once("close", (code) => resolve(code));
  });
}

export function stop(child: ChildProcessWithoutNullStreams): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
  child.once("exit", () => clearTimeout(force));
}

export async function capture(
  command: Command,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string }> {
  const child = start(command, args, { env });
  const timeout = setTimeout(() => stop(child), 30_000);
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.resume();
  child.stdin.end();
  try {
    return { code: await exited(child), stdout };
  } finally {
    clearTimeout(timeout);
  }
}
