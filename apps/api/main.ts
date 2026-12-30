import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { connect, migrate } from "./db.ts";
import { createRedis } from "./rate-limit.ts";

const config = loadConfig();
const db = connect(config.databaseUrl);
const redis = createRedis(config.redisUrl);
await Promise.all([migrate(db), redis.connect()]);
const app = await buildApp(config, db, redis);

// Sem estes ouvintes, uma queda momentânea da conexão derrubaria o processo.
db.on("error", (error) => app.log.error({ err: error }, "conexão com o PostgreSQL perdida"));
redis.on("error", (error) => app.log.error({ err: error }, "conexão com o Redis perdida"));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await Promise.all([db.end(), redis.close()]);
  });
}

await app.listen({ host: config.host, port: config.port });
