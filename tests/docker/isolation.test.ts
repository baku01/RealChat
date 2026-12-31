// Roda contra o servidor completo no Docker, com os CLIs originais. Precisa de LUME_URL, LUME_ADMIN_EMAIL,
// LUME_ADMIN_PASSWORD, acesso ao Docker e cota de 1 GB por usuário (LUME_DISK_GB=1).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

const { LUME_URL: base, LUME_ADMIN_EMAIL: adminEmail, LUME_ADMIN_PASSWORD: adminPassword } = process.env;
const run = promisify(execFile);
const newPassword = () => randomBytes(16).toString("hex");

interface Person {
  id: string;
  token: string;
  container: string;
}
let admin: Record<string, string>;
let ana: Person;
let bruno: Person;

async function request(method: string, path: string, headers: Record<string, string>, body?: object) {
  const response = await fetch(base + path, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
}
async function ok(...args: Parameters<typeof request>) {
  const response = await request(...args);
  assert.ok(response.status < 300, `${args[0]} ${args[1]}: ${response.status} ${response.text}`);
  return response;
}
const as = (person: Person, method: string, path: string, body?: object) =>
  ok(method, path, { authorization: `Bearer ${person.token}` }, body);

const docker = async (...args: string[]) => (await run("docker", args, { maxBuffer: 1e7 })).stdout.trim();
/** Comando dentro do container, como o agente o executaria. */
async function sh(person: Person, script: string): Promise<{ code: number; output: string }> {
  try {
    const { stdout, stderr } = await run("docker", ["exec", person.container, "sh", "-c", script], { maxBuffer: 1e7 });
    return { code: 0, output: (stdout + stderr).trim() };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, output: (stdout + stderr).trim() };
  }
}
const output = async (person: Person, script: string) => {
  const result = await sh(person, script);
  assert.equal(result.code, 0, `${script}: ${result.output}`);
  return result.output;
};

async function createPerson(name: string, accessKey: string): Promise<Person> {
  const email = `${name}@exemplo.com`;
  const password = newPassword();
  const { body: user } = await ok("POST", "/api/admin/users", admin, { email, name, role: "user", password });
  const { body: login } = await ok("POST", "/api/auth/login", {}, { email, password, accessKey });
  const person = { id: user.id, token: login.token, container: `lume-user-${user.id}` };
  await as(person, "POST", "/api/auth/password", { current: password, next: newPassword() });
  return person;
}

before(async () => {
  const login = await ok("POST", "/api/auth/admin-login", {}, { email: adminEmail, password: adminPassword });
  admin = { cookie: login.headers.get("set-cookie")!.split(";")[0]!, "x-lume-client": "ci" };
  const { body: key } = await ok("POST", "/api/admin/keys", admin, { label: "ci", userId: null, expiresAt: null });
  ana = await createPerson("ana", key.secret);
  bruno = await createPerson("bruno", key.secret);
});
after(async () => {
  for (const person of [ana, bruno]) if (person) await request("DELETE", `/api/admin/users/${person.id}`, admin);
});

test("o Claude Code original mostra o link oficial de login dentro do container de cada um", async () => {
  for (const person of [ana, bruno]) {
    const { body } = await as(person, "POST", "/api/providers/claude/login", { method: "default" });
    assert.match(body.url, /^https:\/\/([a-z.]+\.)?(claude\.ai|claude\.com|anthropic\.com)\//);
    assert.equal(body.needsCode, true);
    await as(person, "DELETE", "/api/providers/claude/login");
    assert.equal((await as(person, "POST", "/api/providers/claude/refresh")).body.connected, false);
  }
});

test("o Codex original fala com a OpenAI pela saída controlada", async () => {
  const headers = { authorization: `Bearer ${ana.token}` };
  const { status, body } = await request("POST", "/api/providers/codex/login", headers, { method: "default" });
  if (status === 200) {
    assert.match(body.url, /^https:\/\/([a-z.]+\.)?(openai|chatgpt)\.com\//);
    assert.ok(body.userCode);
  } else assert.equal(body.error.code, "device_code_disabled");
  await as(ana, "DELETE", "/api/providers/codex/login");
});

test("o container não tem rede, privilégios nem escrita fora da pasta da pessoa", async () => {
  assert.equal(await output(ana, "id -u"), "10001");
  assert.equal(await output(ana, "ls /sys/class/net"), "lo");
  const status = await output(ana, "cat /proc/1/status /proc/self/status");
  for (const line of status.match(/^Cap(Eff|Prm|Bnd|Inh|Amb):.*$/gm)!) assert.match(line, /\t0+$/, line);
  assert.deepEqual(status.match(/^NoNewPrivs:.*$/gm), ["NoNewPrivs:\t1", "NoNewPrivs:\t1"]);
  for (const target of ["/app/x", "/etc/x", "/usr/local/bin/x", "/run/lume/x"]) {
    assert.notEqual((await sh(ana, `touch ${target}`)).code, 0, target);
  }
  assert.equal(await output(ana, "ls /run/lume"), "ctl.sock\negress.sock");
  assert.equal(await output(ana, "find / -name 'docker.sock' 2>/dev/null | wc -l"), "0");
});

test("a saída alcança só os domínios liberados", async () => {
  const code = (url: string, options = "") => `curl --silent --output /dev/null --max-time 20 --write-out '%{http_connect}' ${options} ${url}`;
  assert.equal(await output(ana, code("https://api.anthropic.com/")), "200");
  for (const url of ["https://example.com/", "https://api/", "https://postgres/", "https://169.254.169.254/", "https://api.anthropic.com:8443/"]) {
    const result = await sh(ana, code(url));
    assert.notEqual(result.code, 0, url);
    assert.match(result.output, /403$/, url);
  }
  assert.notEqual((await sh(ana, code("https://1.1.1.1/", "--noproxy '*'"))).code, 0, "sem o proxy não há caminho");
  assert.notEqual((await sh(ana, code("http://example.com/", "--noproxy '*'"))).code, 0);
});

test("os arquivos e o canal de um funcionário não aparecem para o outro", async () => {
  await output(ana, "echo segredo-da-ana > ~/nota");
  assert.equal(await output(bruno, "grep -rsl segredo-da-ana /home /tmp /run /app 2>/dev/null | wc -l"), "0");
  assert.notEqual(
    await output(ana, "stat -c %i /run/lume/ctl.sock"),
    await output(bruno, "stat -c %i /run/lume/ctl.sock"),
  );
  // Um comando do agente não consegue se passar pelo runner que já está conectado.
  const intruder = `node -e '
    const socket = require("net").connect("/run/lume/ctl.sock");
    let data = "";
    socket.on("data", (chunk) => (data += chunk)).on("close", () => console.log("fechado:" + data)).on("error", () => {});
    setTimeout(() => { console.log("aberto"); process.exit(); }, 5000).unref();
  '`;
  assert.equal(await output(ana, intruder), "fechado:");
});

test("processador, memória, processos e disco têm limite", async () => {
  assert.equal(await output(ana, "cat /sys/fs/cgroup/pids.max"), "512");
  assert.equal(await output(ana, "cat /sys/fs/cgroup/memory.swap.max"), "0");
  await ok("PATCH", `/api/admin/users/${ana.id}`, admin, { cpus: 0.5, memoryMb: 1024 });
  const id = await docker("inspect", "--format", "{{.Id}}", ana.container);
  await as(ana, "POST", "/api/providers/claude/refresh");
  assert.equal(await docker("inspect", "--format", "{{.Id}}", ana.container), id, "mudar limites não recria o container");
  assert.equal(await output(ana, "cat /sys/fs/cgroup/cpu.max"), "50000 100000");
  assert.equal(await output(ana, "cat /sys/fs/cgroup/memory.max"), String(1024 ** 3));

  const full = await sh(ana, "dd if=/dev/zero of=$HOME/cheio bs=1M count=1500");
  assert.notEqual(full.code, 0);
  assert.match(full.output, /No space left|quota exceeded/i);
  await output(ana, "rm ~/cheio");
  await output(bruno, "dd if=/dev/zero of=$HOME/meu bs=1M count=100 && rm $HOME/meu");
});

test("só o broker fala com o Docker, e ele não tem rede", async () => {
  const compose = async (service: string) => docker("ps", "--quiet", "--filter", "label=com.docker.compose.project=lume", "--filter", `label=com.docker.compose.service=${service}`);
  assert.equal(await docker("inspect", "--format", "{{.HostConfig.NetworkMode}}", await compose("broker")), "none");
  for (const service of ["api", "egress", "caddy", "postgres", "redis"]) {
    const mounts = await docker("inspect", "--format", "{{json .Mounts}}", await compose(service));
    assert.ok(!mounts.includes("docker.sock"), service);
  }
});

test("os arquivos sobrevivem a uma parada e somem com a exclusão do usuário", async () => {
  await docker("stop", "--time", "2", ana.container);
  await as(ana, "POST", "/api/providers/claude/refresh");
  assert.equal(await output(ana, "cat ~/nota"), "segredo-da-ana");

  await ok("DELETE", `/api/admin/users/${ana.id}`, admin);
  assert.equal(await docker("ps", "--all", "--quiet", "--filter", `name=${ana.container}`), "");
  assert.equal(await docker("volume", "ls", "--quiet", "--filter", `name=${ana.container}`), "");
  assert.equal((await request("GET", "/api/auth/me", { authorization: `Bearer ${ana.token}` })).status, 401);
});
