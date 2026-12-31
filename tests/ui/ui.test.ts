// O app e o painel de verdade em navegadores, com a API real e CLIs falsos. Só a parte nativa do Tauri é trocada.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, expect, webkit, type Browser, type BrowserType, type Page } from "@playwright/test";
import { ADMIN, startStack } from "../support.ts";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const DIST = path("../../apps/desktop/dist");
const SHOTS = path("../../screenshots");
const TYPES: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2",
};

let stack: Awaited<ReturnType<typeof startStack>>;
let files: Server;
let address: string;

before(async () => {
  const { app } = JSON.parse(await readFile(path("../../apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
  // A mesma política de segurança do aplicativo instalado.
  const policy = Object.entries(app.security.csp).map(([name, value]) => `${name} ${value}`).join("; ");
  files = createServer((request, response) => {
    const name = normalize(new URL(request.url!, "http://x").pathname);
    readFile(join(DIST, name === "/" ? "index.html" : name)).then(
      (body) => response.writeHead(200, { "content-type": TYPES[extname(name)] ?? "text/html", "content-security-policy": policy }).end(body),
      () => response.writeHead(404).end(),
    );
  });
  files.listen(0, "127.0.0.1");
  await once(files, "listening");
  address = `http://127.0.0.1:${(files.address() as AddressInfo).port}`;
  stack = await startStack({ LUME_ALLOWED_ORIGINS: address, LUME_COOKIE_SECURE: "false" });
  await mkdir(SHOTS, { recursive: true });
});
after(async () => {
  files?.close();
  await stack?.close();
});

interface Native {
  opened: string[];
  saved: { name: string; text: string }[];
  session: string | null;
}

async function openPage(browser: Browser) {
  const context = await browser.newContext({ locale: "pt-BR", viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error" && /Content.Security.Policy|Refused to/i.test(message.text())) problems.push(message.text());
  });
  await page.addInitScript(() => {
    const native: Native = { opened: [], saved: [], session: null };
    const commands: Record<string, (args: any) => unknown> = {
      session_load: () => native.session,
      session_save: ({ value }) => void (native.session = value),
      session_clear: () => void (native.session = null),
      open_external: ({ url }) => void native.opened.push(url),
      save_text: (file) => Boolean(native.saved.push(file)),
    };
    Object.assign(window, {
      native,
      __TAURI_INTERNALS__: { invoke: async (name: string, args: unknown) => commands[name]!(args) ?? null },
    });
  });
  const native = () => page.evaluate(() => (window as unknown as { native: Native }).native);
  return { page, problems, native };
}

async function signIn(page: Page, credentials: { email: string; password: string }) {
  await page.goto(address);
  await page.getByLabel("Endereço do servidor").fill(stack.url);
  await page.getByLabel("Chave de acesso").fill(stack.key);
  await page.getByLabel("E-mail").fill(credentials.email);
  await page.getByLabel("Senha").fill(credentials.password);
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page.getByRole("heading", { name: "O que vamos fazer?" })).toBeVisible();
}

async function withBrowser(type: BrowserType, run: (browser: Browser) => Promise<void>) {
  const browser = await type.launch();
  try {
    await run(browser);
  } finally {
    await browser.close();
  }
}

for (const type of [chromium, webkit]) {
  test(`o aplicativo conecta a conta, conversa e pede autorização (${type.name()})`, () =>
    withBrowser(type, async (browser) => {
      const person = await stack.person("Ana Souza");
      const colleague = await stack.person("Bruno Lima");
      const { page, problems, native } = await openPage(browser);
      const shot = (name: string) => page.screenshot({ path: join(SHOTS, `${type.name()}-${name}.png`) });
      const send = async (text: string) => {
        await page.getByLabel("Mensagem", { exact: true }).fill(text);
        await page.keyboard.press("Enter");
      };
      const answers = page.locator(".message.assistant");
      const menu = async (item: string) => {
        await page.getByRole("button", { name: "Mais opções" }).click();
        await page.locator("#conversation-menu").getByText(item, { exact: true }).click();
      };
      try {
        await signIn(page, stack.credentials(person));
        await shot("1-conectar-conta");
        await expect(page.getByRole("button", { name: "Enviar" })).toBeDisabled();

        await page.getByRole("button", { name: "Conectar", exact: true }).click();
        await page.getByLabel("Código mostrado na página").fill("codigo-bom");
        assert.deepEqual((await native()).opened, ["https://claude.ai/oauth/authorize?state=abc"]);
        await shot("2-login");
        await page.getByRole("button", { name: "Confirmar" }).click();
        await expect(page.getByRole("dialog")).toHaveCount(0);

        await send("Mostre um exemplo formatado");
        await expect(answers.getByRole("heading", { name: "Resumo" })).toBeVisible();
        await expect(answers.locator("table td").first()).toHaveText("Um");
        await expect(answers.locator(".katex").first()).toBeVisible();
        await expect(answers.getByRole("button", { name: "Copiar código" })).toBeVisible();
        await expect(answers.locator('img[src*="exemplo.com"]')).toHaveCount(0);
        await answers.getByText("um link").click();
        assert.equal((await native()).opened.at(-1), "https://exemplo.com/pagina");
        assert.equal(new URL(page.url()).origin, address);
        await expect(page.getByRole("button", { name: "Gerar outra resposta" })).toBeEnabled();
        await shot("3-resposta");

        await send("comando");
        const card = page.getByRole("alertdialog", { name: "Autorizar esta ação?" });
        await expect(card).toContainText("rm arquivo");
        await shot("4-autorizacao");
        await card.getByRole("button", { name: "Permitir", exact: true }).click();
        await expect(card).toHaveCount(0);
        await expect(answers).toHaveCount(2);
        await expect(page.getByRole("button", { name: "Gerar outra resposta" }).last()).toBeEnabled();

        await page.getByRole("button", { name: "Editar mensagem" }).last().click();
        await page.locator(".edit textarea").fill("espera");
        await page.locator(".edit").getByRole("button", { name: "Enviar" }).click();
        await expect(answers.last()).toContainText("esperando");
        await page.getByRole("button", { name: "Parar" }).click();
        await expect(page.getByText("Resposta interrompida.")).toBeVisible();
        await expect(page.getByText("2/2")).toBeVisible();
        await page.getByRole("button", { name: "Versão anterior" }).click();
        await expect(page.getByText("1/2")).toBeVisible();
        await expect(answers.last()).toContainText("rm arquivo");

        await menu("Renomear");
        await page.getByLabel("Título").fill("Relatório de janeiro");
        await page.getByRole("button", { name: "Salvar" }).click();
        await expect(page.locator(".conversation > header h1")).toHaveText("Relatório de janeiro");
        await menu("Exportar em Markdown");
        await expect.poll(async () => (await native()).saved.length).toBe(1);
        const [file] = (await native()).saved;
        assert.match(file!.text, /## Resumo/);

        await menu("Compartilhar");
        await shot("5-compartilhar");
        await page.getByRole("checkbox", { name: /Bruno Lima/ }).check();
        await page.getByRole("button", { name: "Salvar" }).click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        const { conversations } = await colleague.call<{ conversations: unknown[] }>("GET", "/api/conversations?view=shared");
        assert.equal(conversations.length, 1);

        await page.getByLabel("Buscar conversas").fill("nada disso");
        await expect(page.getByText("Nada encontrado.")).toBeVisible();
        await page.getByLabel("Buscar conversas").fill("janeiro");
        await expect(page.locator(".chat-link")).toHaveCount(1);

        await page.emulateMedia({ colorScheme: "dark" });
        await shot("6-escuro");
        await page.setViewportSize({ width: 420, height: 700 });
        await shot("7-estreito");
        const width = await page.evaluate(() => document.documentElement.scrollWidth);
        assert.ok(width <= 420, `a página não pode rolar para o lado: ${width}px`);
        await page.getByRole("button", { name: "Mostrar conversas" }).click();
        await shot("8-lista-estreita");
        await page.getByRole("button", { name: "Configurações" }).click();
        await shot("9-configuracoes");
        await page.getByRole("button", { name: "Fechar", exact: true }).last().click();

        await page.setViewportSize({ width: 1100, height: 760 });
        await menu("Excluir");
        await page.getByRole("dialog").getByRole("button", { name: "Excluir" }).click();
        await expect(page.getByRole("heading", { name: "O que vamos fazer?" })).toBeVisible();
        assert.deepEqual(problems, []);
      } catch (error) {
        await shot("falha");
        throw error;
      }
    }));
}

test("o painel define provedores, funções e limites", () =>
  withBrowser(chromium, async (browser) => {
    const person = await stack.person("Carla Dias");
    const { page, problems } = await openPage(browser);
    try {
      await page.goto(`${stack.url}/admin/`);
      await page.getByLabel("E-mail").fill(ADMIN.email);
      await page.getByLabel("Senha").fill(ADMIN.password);
      await page.getByRole("button", { name: "Entrar" }).click();
      await page.getByRole("link", { name: "Provedores" }).click();
      await expect(page.getByLabel("Modelos permitidos").first()).toHaveValue(/opus/);
      await page.screenshot({ path: join(SHOTS, "painel-1-provedores.png"), fullPage: true });

      await page.getByRole("link", { name: "Usuários" }).click();
      await page.getByRole("row", { name: /Carla Dias/ }).getByRole("button", { name: "Editar" }).click();
      await page.getByLabel("Compartilhar conversas").uncheck();
      await page.getByLabel("Limite de memória (MB)").fill("1024");
      await page.screenshot({ path: join(SHOTS, "painel-2-usuario.png"), fullPage: true });
      await page.getByRole("button", { name: "Salvar" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await person.refused("GET", "/api/people", undefined, 403, "feature_disabled");
      const { rows } = await stack.db.query("select memory_mb from users where id = $1", [person.user.id]);
      assert.equal(rows[0].memory_mb, 1024);

      await page.getByRole("link", { name: "Auditoria" }).click();
      await expect(page.getByText("Usuário alterado").first()).toBeVisible();
      await page.screenshot({ path: join(SHOTS, "painel-3-auditoria.png"), fullPage: true });
      assert.deepEqual(problems, []);
    } catch (error) {
      await page.screenshot({ path: join(SHOTS, "painel-falha.png"), fullPage: true });
      throw error;
    }
  }));
