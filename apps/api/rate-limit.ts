import { createClient } from "redis";
import { AppError } from "./errors.ts";

export const createRedis = (url: string) => createClient({ url });
export type Redis = ReturnType<typeof createRedis>;

const WINDOW_SECONDS = 15 * 60;

/** Limita tentativas de login por IP, por conta e pela combinação dos dois. */
export function loginLimiter(redis: Redis, prefix: string) {
  const buckets = (ip: string, email: string): [key: string, limit: number][] => [
    [`${prefix}login:ip:${ip}`, 50],
    [`${prefix}login:email:${email}`, 50],
    [`${prefix}login:pair:${ip}:${email}`, 10],
  ];

  return {
    /** Conta a tentativa antes de verificar a senha, para que pedidos simultâneos não furem o limite. */
    async attempt(ip: string, email: string): Promise<void> {
      const counts = await Promise.all(
        buckets(ip, email).map(async ([key, limit]) => {
          const [count] = await redis.multi().incr(key).expire(key, WINDOW_SECONDS, "NX").exec();
          return Number(count) > limit;
        }),
      );
      if (counts.some(Boolean)) throw new AppError("rate_limited");
    },
    /** Um acerto não conta: a empresa inteira pode sair para a internet pelo mesmo IP. */
    async succeeded(ip: string, email: string): Promise<void> {
      const [byIp, byEmail, pair] = buckets(ip, email).map(([key]) => key);
      const undo = redis.multi().del(pair!);
      for (const key of [byIp!, byEmail!]) undo.decr(key).expire(key, WINDOW_SECONDS, "NX");
      await undo.exec();
    },
  };
}
