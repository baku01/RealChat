# Lume

Aplicativo interno de agentes: um servidor da empresa roda os CLIs originais (Claude Code, Codex e outros) e o app
de desktop conversa com eles. **Não há chave de API.** Cada funcionário entra com a própria conta em cada provider.

Arquitetura, modelo de dados e etapas: [docs/ARQUITETURA.md](docs/ARQUITETURA.md).

## Situação

| Parte | Estado |
| - | - |
| Login no Lume, usuários, chaves de acesso, auditoria, painel e app (etapa 1) | Implementado |
| Adaptadores e login do Claude Code e do Codex (`apps/agent`) | Implementado, ainda sem tela no app |
| Containers por usuário e conversas no app (restante da etapa 2) | A fazer |
| Etapas 3 a 10 | A fazer |

## Instalar o servidor

Requisitos: Linux com Docker Engine e o plugin Compose, portas 80 e 443 livres e um domínio apontado para o servidor.

1. Crie a configuração e preencha os três valores:

   ```bash
   cd infra && cp .env.example .env
   ```

2. Suba os serviços. As tabelas do banco são criadas sozinhas.

   ```bash
   docker compose up --build --detach --wait
   ```

3. Crie o primeiro administrador. A senha é pedida no terminal e não aparece na tela.

   ```bash
   docker compose exec api node apps/api/cli.ts create-admin --email voce@empresa.com --name "Seu nome"
   ```

4. Abra `https://SEU-DOMINIO/admin/`, crie os usuários e uma chave de acesso. A chave aparece uma única vez.

### Servidor sem acesso pela internet

Com `LUME_TLS=internal`, o Caddy cria um certificado próprio. Cada computador precisa confiar nele, senão o app não
conecta. Exporte o certificado e distribua pela ferramenta de gestão da empresa:

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt lume-ca.crt
```

### Atualizar e fazer backup

Atualize o código e repita `docker compose up --build --detach --wait`. Para o backup do banco:

```bash
docker compose exec -T postgres pg_dump -U lume -Fc lume > lume.dump
```

## Usar o app

Os instaladores de Linux, Windows e macOS saem em cada execução do GitHub Actions, em *Artifacts*. Eles não têm
assinatura Apple Developer nem Authenticode, então o sistema mostra um aviso ao instalar.

O funcionário informa o endereço do servidor, a chave de acesso, o e-mail e a senha provisória, que é trocada no
primeiro acesso. A sessão fica no cofre de credenciais do sistema operacional.

## Testar um provider pelo terminal

Usa a sua própria conta e as ferramentas do seu computador, na pasta atual, e pede confirmação antes das ações
sensíveis. O Claude Code vem com o Agent SDK; o Codex precisa estar instalado (`npm i -g @openai/codex@0.180.0`).

```bash
node apps/agent/cli.ts claude login
```

```bash
node apps/agent/cli.ts claude ask "o que há nesta pasta?"
```

Troque `claude` por `codex` para o outro provider. No Codex, o login por código de dispositivo precisa estar ativo
nas configurações de segurança do ChatGPT.

## Desenvolver

Requer Node 26 e, para o app, Rust e as
[dependências do Tauri](https://v2.tauri.app/start/prerequisites/). A API precisa de PostgreSQL e Redis:

```bash
DATABASE_URL=postgres://localhost/lume REDIS_URL=redis://localhost LUME_COOKIE_SECURE=false LUME_ALLOWED_ORIGINS=http://localhost:1420 npm run api
```

| Comando | O que faz |
| - | - |
| `npm run admin` | Painel em `http://localhost:1421/admin/` |
| `npm run desktop` | App em modo de desenvolvimento |
| `npm run build` | Confere os tipos e gera as duas interfaces web |
| `npm test` | Testes; exige `DATABASE_URL` com permissão para criar bancos e `REDIS_URL` |

O CI roda os testes com PostgreSQL e Redis reais, os CLIs originais sem conta, a instalação pelo Compose e o build
do app nos três sistemas.
