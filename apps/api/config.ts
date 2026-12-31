import { z } from "zod";

const flag = z.enum(["true", "false"]).transform((value) => value === "true");

const Env = z.object({
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  // Origens dos webviews do Tauri: macOS/Linux e Windows.
  LUME_ALLOWED_ORIGINS: z
    .string()
    .default("tauri://localhost,http://tauri.localhost,https://tauri.localhost"),
  /** Endereços do proxy reverso, em IP, CIDR ou nome do proxy-addr (ex.: "uniquelocal"). Vazio: nenhum. */
  LUME_TRUST_PROXY: z.string().default(""),
  LUME_COOKIE_SECURE: flag.default(true),
  LUME_BROKER_SOCKET: z.string().default("/run/lume-broker/broker.sock"),
  /** Pasta com um socket por usuário, montada também no proxy de saída e nos containers. */
  LUME_SOCKETS_DIR: z.string().default("/run/lume-sockets"),
  /** Tempo sem uso até o container do usuário ser parado. */
  LUME_IDLE_MINUTES: z.coerce.number().min(1).max(10_080).default(30),
  LUME_LOG_LEVEL: z.enum(["silent", "error", "warn", "info", "debug"]).default("info"),
});

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  redisPrefix: string;
  host: string;
  port: number;
  allowedOrigins: string[];
  trustProxy: string;
  cookieSecure: boolean;
  brokerSocket: string;
  socketsDir: string;
  idleMs: number;
  logLevel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`Variáveis de ambiente ausentes ou inválidas: ${names}`);
  }
  const value = parsed.data;
  return {
    databaseUrl: value.DATABASE_URL,
    redisUrl: value.REDIS_URL,
    redisPrefix: "lume:",
    host: value.HOST,
    port: value.PORT,
    allowedOrigins: value.LUME_ALLOWED_ORIGINS.split(",").map((item) => item.trim()).filter(Boolean),
    trustProxy: value.LUME_TRUST_PROXY,
    cookieSecure: value.LUME_COOKIE_SECURE,
    brokerSocket: value.LUME_BROKER_SOCKET,
    socketsDir: value.LUME_SOCKETS_DIR,
    idleMs: value.LUME_IDLE_MINUTES * 60_000,
    logLevel: value.LUME_LOG_LEVEL,
  };
}
