// Cria o primeiro administrador: node apps/api/cli.ts create-admin --email voce@empresa.com --name "Seu nome"
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { CreateUserBody, PASSWORD_MIN } from "@lume/contracts";
import { audit } from "./audit.ts";
import { loadConfig } from "./config.ts";
import { hashPassword } from "./crypto.ts";
import { connect, migrate, transaction } from "./db.ts";
import { isUniqueViolation } from "./errors.ts";

/** A senha vem do terminal (sem eco) ou do stdin, nunca de um argumento visível em `ps`. */
async function readPassword(): Promise<string> {
  const interactive = process.stdin.isTTY === true;
  if (interactive) process.stderr.write(`Senha (mínimo de ${PASSWORD_MIN} caracteres): `);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input: process.stdin, output: silent, terminal: interactive });
  const password = await reader.question("");
  reader.close();
  if (interactive) process.stderr.write("\n");
  return password;
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { email: { type: "string" }, name: { type: "string" } },
  });
  if (positionals[0] !== "create-admin" || !values.email || !values.name) {
    console.error('Uso: node apps/api/cli.ts create-admin --email EMAIL --name "NOME"');
    return 2;
  }
  const parsed = CreateUserBody.safeParse({ ...values, role: "admin", password: await readPassword() });
  if (!parsed.success) {
    console.error(`Valores inválidos: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
    return 2;
  }
  const { email, name, password } = parsed.data;
  const db = connect(loadConfig().databaseUrl);
  try {
    await migrate(db);
    const passwordHash = await hashPassword(password);
    await transaction(db, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `insert into users (email, name, role, password_hash, must_change_password)
         values ($1, $2, 'admin', $3, false) returning id`,
        [email, name, passwordHash],
      );
      await audit(client, { action: "user.created", target: rows[0]!.id, detail: { email, role: "admin", via: "cli" } });
    });
    console.log(`Administrador criado: ${email}`);
    return 0;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    console.error(`Já existe um usuário com o e-mail ${email}`);
    return 1;
  } finally {
    await db.end();
  }
}

process.exitCode = await main();
