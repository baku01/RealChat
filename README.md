# Lume

Aplicativo interno de agentes: um servidor da empresa roda os CLIs originais (Claude Code, Codex e outros) e o app
de desktop conversa com eles. **Não há chave de API.** Cada funcionário entra com a própria conta em cada provider.

Arquitetura, modelo de dados e etapas: [docs/ARQUITETURA.md](docs/ARQUITETURA.md).

## Situação

| Parte | Estado |
| - | - |
| Login no Lume, usuários, chaves de acesso, auditoria, painel e app (etapa 1) | Implementado |
| Container por usuário, login no Claude Code e no Codex, conversas, permissões e streaming (etapa 2) | Implementado |
| Etapas 3 a 10 | A fazer |

## Instalar o servidor

Requisitos: Linux com Docker Engine 26 ou mais novo e o plugin Compose, portas 80 e 443 livres e um domínio apontado
para o servidor.

1. Prepare o disco do Docker (seção seguinte) ou defina `LUME_DISK_GB=off` no `.env`.

2. Crie a configuração e preencha `LUME_DOMAIN`, `LUME_TLS` e `POSTGRES_PASSWORD`. Os outros valores têm um padrão.

   ```bash
   cd infra && cp .env.example .env
   ```

3. Construa as imagens, incluindo a dos containers dos funcionários:

   ```bash
   docker compose --profile build build
   ```

4. Suba os serviços. As tabelas do banco são criadas sozinhas.

   ```bash
   docker compose up --detach --wait
   ```

5. Crie o primeiro administrador. A senha é pedida no terminal e não aparece na tela.

   ```bash
   docker compose exec api node apps/api/cli.ts create-admin --email voce@empresa.com --name "Seu nome"
   ```

6. Abra `https://SEU-DOMINIO/admin/`, crie os usuários e uma chave de acesso. A chave aparece uma única vez. Em
   *Provedores*, defina os modelos permitidos.

### Limite de disco por funcionário

O Docker só aplica o limite se os dados dele estiverem em XFS montado com `pquota`. Se não estiverem, o serviço
`broker` não sobe e o registro dele explica o motivo. Com um disco dedicado (aqui `/dev/sdb`, que **será apagado**):

```bash
sudo mkfs.xfs /dev/sdb
```

```bash
echo '/dev/sdb /docker-data xfs defaults,pquota 0 2' | sudo tee -a /etc/fstab && sudo mkdir -p /docker-data && sudo mount /docker-data
```

Depois acrescente `"data-root": "/docker-data"` ao `/etc/docker/daemon.json` e reinicie o Docker. Faça isso antes da
instalação: imagens e volumes que já existam não são movidos. O limite vale para cada volume a partir da criação dele.

### Acesso à internet dos agentes

Os containers não têm rede. Só alcançam os domínios de login e uso do Claude e do ChatGPT, por um proxy. Para liberar
outros, como registros de pacotes, use `LUME_EGRESS_ALLOW` no `.env`. Cada domínio liberado é também um caminho por
onde o agente pode enviar arquivos, então inclua só o necessário. As recusas aparecem em `docker compose logs egress`.

### Isolamento mais forte com gVisor

Instale o [gVisor](https://gvisor.dev/docs/user_guide/install/), registre o `runsc` no Docker com a opção
`--host-uds=open`, que permite usar os sockets do Lume, e defina `LUME_RUNTIME=runsc`. O CI não testa essa combinação.

### Servidor sem acesso pela internet

Com `LUME_TLS=internal`, o Caddy cria um certificado próprio. Cada computador precisa confiar nele, senão o app não
conecta. Exporte o certificado e distribua pela ferramenta de gestão da empresa:

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt lume-ca.crt
```

### Atualizar e fazer backup

Atualize o código e repita os passos 3 e 4. O container de cada funcionário passa para a imagem nova no próximo uso,
sem perder arquivos nem o login. Para o backup do banco:

```bash
docker compose exec -T postgres pg_dump -U lume -Fc lume > lume.dump
```

Os arquivos dos agentes ficam nos volumes `lume-user-<id>`. Eles guardam também a sessão de cada funcionário no Claude
e no ChatGPT: proteja uma cópia deles como protegeria senhas. Sem eles, as conversas continuam no banco e cada pessoa
entra de novo na própria conta.

## Usar o app

Os instaladores de Linux, Windows e macOS saem em cada execução do GitHub Actions, em *Artifacts*. Eles não têm
assinatura Apple Developer nem Authenticode, então o sistema mostra um aviso ao instalar.

O funcionário informa o endereço do servidor, a chave de acesso, o e-mail e a senha provisória, que é trocada no
primeiro acesso. A sessão fica no cofre de credenciais do sistema operacional.

Antes da primeira conversa, ele conecta a própria conta:

- **Claude Code**: o app abre a página de login; no fim ela mostra um código, que é colado no app.
- **Codex**: o app mostra um código para digitar na página do ChatGPT. O login por código de dispositivo precisa estar
  ativo nas configurações de segurança do ChatGPT.

O agente pede autorização antes de ações como rodar comandos e alterar arquivos. Editar uma mensagem ou gerar outra
resposta não desfaz o que já foi alterado nos arquivos.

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
| `npm run test:ui` | O app e o painel em Chromium e WebKit, depois de `npm run build` |
| `npm run test:docker` | Isolamento em um servidor completo no Docker |

Sem o `broker`, a API sobe e o painel funciona, mas conectar contas e conversar exigem o servidor com Docker.

O CI roda os testes com PostgreSQL e Redis reais, os CLIs originais sem conta, a instalação pelo Compose com cota de
disco e o build do app nos três sistemas. As telas ficam no artefato *telas* de cada execução.
