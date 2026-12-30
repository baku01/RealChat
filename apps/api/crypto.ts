import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

// Parâmetros recomendados pela OWASP para scrypt.
const COST: Required<Pick<ScryptOptions, "N" | "r" | "p">> = { N: 2 ** 17, r: 8, p: 1 };
const KEY_LENGTH = 32;

function derive(password: string, salt: Buffer, cost: typeof COST, length: number): Promise<Buffer> {
  // O scrypt usa 128 * N * r bytes; a folga cobre os blocos auxiliares.
  const maxmem = 256 * cost.N * cost.r;
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, length, { ...cost, maxmem }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST, KEY_LENGTH);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, key] = stored.split("$");
  if (scheme !== "scrypt" || !N || !r || !p || !salt || !key) throw new Error("Hash de senha inválido");
  const expected = Buffer.from(key, "base64url");
  const cost = { N: Number(N), r: Number(r), p: Number(p) };
  return timingSafeEqual(await derive(password, Buffer.from(salt, "base64url"), cost, expected.length), expected);
}

let dummy: Promise<string> | undefined;

/** Gasta o mesmo tempo de uma verificação real, para não revelar quais e-mails existem. */
export async function wastePasswordCheck(password: string): Promise<void> {
  dummy ??= hashPassword(randomBytes(16).toString("hex"));
  await verifyPassword(password, await dummy);
}

/** Tokens têm 256 bits aleatórios, então um hash rápido basta. */
export const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();

export const newSessionToken = (): string => randomBytes(32).toString("base64url");

export function newAccessKey(): { secret: string; prefix: string } {
  const secret = `lume_${randomBytes(32).toString("base64url")}`;
  return { secret, prefix: secret.slice(0, 11) };
}
