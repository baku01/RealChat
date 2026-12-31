# Lume: arquitetura, modelo de dados e etapas

O Lume é um aplicativo interno: um servidor roda os agentes de código (Claude Code, Codex e outros) e os serve ao
app dos funcionários. **Não há chave de API da empresa.** Cada funcionário entra com a própria conta em cada
provider, uma vez, e a sessão fica só no container dele.

Referências consultadas em 30/12/2026:

- Claude Agent SDK 0.3.358: [hospedagem](https://code.claude.com/docs/en/agent-sdk/hosting),
  [implantação segura](https://code.claude.com/docs/en/agent-sdk/secure-deployment),
  [referência TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript),
  [rede](https://code.claude.com/docs/en/network-config) e
  [termos](https://code.claude.com/docs/en/legal-and-compliance).
- Codex 0.180.0: [protocolo do app-server](https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs/app-server-protocol/schema/typescript).
- [T3 Code](https://github.com/pingdotgg/t3code) (MIT), commit `478e1e6`: base da forma de conversar com cada CLI.

## 1. Componentes

```text
 App Tauri ──HTTPS/WSS──┐                       ┌── PostgreSQL
 Painel admin ──HTTPS───┤                       ├── Redis (limites de taxa)
                        ▼                       ├── ClamAV
                     Caddy (TLS) ──► api ───────┘
                                      │  ▲
              broker.sock (só api) ───┘  │ ctl.sock (um por usuário)
                        ▼                │
                     broker ──Docker──► container do usuário (--network none)
                                         │  runner ─┬─ Claude Code (Agent SDK)
                                         │          ├─ Codex (app-server)
                                         │          └─ outros
                                         │ egress.sock (um por usuário)
                                         ▼
                                      egress ──HTTPS──► só os domínios permitidos
```

| Serviço | Responsabilidade | O que ele **não** faz |
| - | - | - |
| `api` | Login no Lume, conversas, uploads, painel, WebSocket | Ler credenciais dos providers ou abrir arquivos do workspace |
| `broker` | Criar, parar e apagar containers e cotas de disco | Aceitar especificações livres: recebe só o id do usuário e limites numéricos |
| `egress` | Túnel HTTPS com lista de domínios permitidos | Decifrar o tráfego ou alcançar a rede interna |
| `agent` (imagem) | Runner e CLIs originais, dentro do container do usuário | Alcançar rede, arquivos ou contas de outro usuário |

Um único processo `api` por instalação. Escalar horizontalmente exigiria fixar cada usuário a uma instância.

### Providers

O runner tem uma interface comum, e cada provider é um adaptador que fala o protocolo do próprio CLI, sem modificar
o binário. É o mesmo desenho do T3 Code.

| Provider | Comunicação | Login | Etapa |
| - | - | - | - |
| Claude Code | Agent SDK, que inicia o binário original e troca JSON via stdio | `claude auth login`: abre o link e cola o código | 2 |
| Codex | `codex app-server`, JSON-RPC via stdio | `account/login/start` com código de dispositivo | 2 |
| OpenCode | `opencode serve`, HTTP local no container | Login do próprio OpenCode | 3 |
| GitHub Copilot, Cursor e outros com ACP | Agent Client Protocol via stdio | Login do próprio CLI | 3 |

O app recebe os mesmos eventos (texto, raciocínio, início e fim de ferramenta), pedidos de permissão e resultado com
tokens, seja qual for o provider. A conversa pertence a um provider. Trocar de provider ramifica a conversa e leva a transcrição como contexto.

### Login nos providers

1. O funcionário escolhe o provider no app. O runner inicia o fluxo oficial do CLI dentro do container.
2. O app mostra o link, ou o link e o código do dispositivo, e abre o navegador do funcionário.
3. No Claude, a página mostra um código de uso único, que o app repassa ao `stdin` do CLI. O Lume não registra,
   não grava e não lê a credencial: o sucesso é o código de saída do CLI e o `auth status`.
4. O CLI guarda a sessão no volume do usuário, montado só no container dele.

Os métodos por chave de API não são oferecidos. No Claude Code, a política gerenciada `forceLoginMethod: claudeai`
reforça isso.

### Isolamento por usuário

`--network none`, `--cap-drop ALL`, `no-new-privileges`, raiz somente leitura, usuário sem privilégios, limites de
CPU, memória e processos, e cota de disco no volume. `LUME_RUNTIME=runsc` ativa o gVisor.

- CPU e memória têm um padrão da instalação e podem mudar por usuário no painel, com efeito no próximo uso. A cota de
  disco é da instalação e fica fixada quando o volume do usuário é criado.
- O container liga no primeiro uso, desliga após `LUME_IDLE_MINUTES` sem atividade e mantém os arquivos no volume.

- O caminho do socket identifica o usuário, então um container não consegue se passar por outro.
- A `api` nunca abre arquivos do workspace: um link simbólico criado pelo agente poderia apontar para fora dele. Toda
  leitura passa pelo runner.
- O container agora guarda a sessão do funcionário nos providers. Por isso a saída de rede é uma lista de domínios:
  sem ela, um arquivo malicioso poderia induzir o agente a enviar a credencial para fora. Quem administra o servidor
  (root) tecnicamente consegue ler o volume.

### Permissões

Claude usa `canUseTool`; Codex usa `item/commandExecution/requestApproval` e `item/fileChange/requestApproval`. Os
dois viram o mesmo pedido na tela, e a execução espera a resposta. O sandbox interno do Codex fica desligado porque
o container já é o limite e não tem os privilégios de que ele precisa; a aprovação continua ativa.

### Edição, nova geração e ramificação

As mensagens formam uma árvore (`parent_id`). Cada resposta guarda a referência da sessão no provider:

- Claude: `resume`, `resumeSessionAt` e `forkSession`;
- Codex: `thread/resume` e `thread/fork` com `lastTurnId`.

Se a sessão em disco não existir mais, o runner recompõe o contexto com as mensagens salvas no PostgreSQL.

Editar ou gerar de novo volta a conversa, não os arquivos: o que o agente já alterou na pasta continua lá. Um ramo em
conversa nova usa a mesma pasta. Quem continua a conversa de um colega recebe só o texto, em uma pasta vazia do próprio
container.

### Modelo padrão

O admin define, por provider, a lista de modelos permitidos e o padrão. A `api` confere o modelo a cada mensagem e
recusa um que não esteja na lista.

### Limites de uso

Sem chave da empresa não há fatura central nem orçamento em dólares: o consumo é do plano de cada funcionário. O
painel passa a limitar **tokens por mês, por usuário e por provider**, com consumo em tempo real, aviso em 80% e
bloqueio de novas execuções em 100%. Os números vêm do `usage` informado por cada CLI.

### Autenticação no Lume

- App: chave de acesso + e-mail + senha. A sessão fica no cofre de credenciais do sistema operacional.
- Painel: e-mail e senha de um administrador, com cookie `HttpOnly` e `SameSite=Strict`.
- Senhas com scrypt; tokens de sessão e chaves de acesso têm 256 bits aleatórios e são guardados só como SHA-256.
- Revogar a chave, desativar o usuário ou redefinir a senha vale já na requisição seguinte.

## 2. Modelo de dados (PostgreSQL)

| Tabela | Campos principais | Etapa |
| - | - | - |
| `users` | `email`, `password_hash`, `role`, `active`, `must_change_password` | 1 |
| `access_keys` | `key_hash`, `prefix`, `user_id?`, `expires_at?`, `revoked_at?` | 1 |
| `sessions` | `token_hash`, `user_id`, `access_key_id`, `kind`, `expires_at` | 1 |
| `audit_log` | `actor_id`, `action`, `target`, `detail`, `ip`, `at` (somente inserção) | 1 |
| `providers` | `id`, `enabled`, `models[]`, `default_model` | 2 |
| `provider_accounts` | `user_id`, `provider`, `connected`, `label`, `checked_at` (nunca a credencial) | 2 |
| `conversations` | `user_id`, `provider`, `model`, `title`, `pinned`, `archived`, `active_leaf_id`, `workspace_id` | 2 |
| `messages` | `parent_id`, `role`, `blocks`, `text`, `status`, `error`, `provider_ref`, `provider_ref_used` | 2 |
| `runs` | `user_id`, `conversation_id`, `provider`, `model`, tokens, início e fim (mesmo id da resposta) | 2 |
| `conversation_shares` | `conversation_id`, `user_id` | 2 |
| `users` (novas colunas) | `features[]` (`claude`, `codex`, `share`), `cpus?`, `memory_mb?` | 2 |
| `uploads` | `user_id`, `name`, `mime`, `size`, `sha256`, `status` | 4 |
| `settings` | limite e tipos de upload, domínios permitidos, fuso | 4 |
| `usage_monthly`, `usage_limits`, `usage_alerts` | tokens por mês, usuário e provider; avisos únicos de 80% e 100% | 5 |
| `artifacts`, `artifact_versions` | arquivos gerados e versões | 6 |
| `projects`, `project_files`, `memories` | instruções, conhecimento e memória | 7 |
| `schedules` | cron, fuso, próxima execução | 9 |

## 3. Etapas

Os testes rodam só no GitHub Actions. Uma etapa fecha quando eles passam, e uma função só aparece na tela quando está
implementada.

| # | Entrega | Testes no CI |
| - | - | - |
| 1 | Login no Lume, usuários, chaves de acesso, sessões, auditoria, painel e app | Integração com PostgreSQL e Redis; build nos três sistemas |
| 2 | Containers isolados, login no Claude Code e no Codex, conversas, permissões, streaming | Protocolo de cada CLI, isolamento em Docker real |
| 3 | OpenCode e providers ACP | Protocolo de cada CLI |
| 4 | Upload com validação e antimalware | ClamAV real (arquivo de teste EICAR) |
| 5 | Limites de uso, modelos e consumo em tempo real no painel | Limites, avisos e bloqueio |
| 6 | Criação: visualização ao vivo, edição e versões | Versões, isolamento da página gerada |
| 7 | Projetos, instruções pessoais, memória, conversa temporária | Integração |
| 8 | Pesquisa com fontes e modo aprofundado | Extração de fontes, relatório |
| 9 | Segundo plano, agendamentos, Git remoto e pastas do computador | Cron, confinamento de caminhos em Rust |
| 10 | Bandeja, atalho global, notificações, janelas e atualização automática | Build nos três sistemas |

## 4. Limites de viabilidade e alternativas

| Ponto | Situação | Alternativa adotada |
| - | - | - |
| Conta única para todos | Os termos do Claude não permitem atender vários usuários com um login Pro, Max ou Ultra | Cada funcionário entra com a própria conta. Planos Team e Enterprise dão um assento a cada um |
| Orçamento em dólares e chave cifrada | Deixaram de existir com a decisão de usar só login | Limites de tokens por usuário e provider |
| Uso por gente de fora | O desenho e os termos dos planos são para uso próprio | Só uso interno |
| Login no Codex | O código de dispositivo precisa estar ativo nas configurações de segurança do ChatGPT | O app mostra essa instrução quando a OpenAI recusa |
| Funções diferentes por provider | Cada CLI tem recursos próprios (por exemplo, busca na web e subagentes) | O app mostra só o que o provider da conversa oferece |
| Limite de disco | O Docker só limita volumes em XFS com `pquota` | O README mostra como preparar; sem isso, `LUME_DISK_GB=off` roda sem o limite |
| Desfazer arquivos ao editar uma mensagem | Os providers não oferecem isso de forma comum | A conversa volta, os arquivos não |
| Internet no sandbox | `--network none` impede acesso livre | Saída pelo `egress`, com domínios definidos pelo admin |
| Marca | Os termos não permitem usar o nome ou o logotipo do Claude Code e do T3 Code na identidade do produto | Nome e identidade próprios (Lume) |
| Avisos ao instalar | macOS e Windows alertam sobre apps não assinados | Requer certificados Apple Developer e Authenticode |
| Atualização automática | Exige par de chaves de assinatura; no Linux só funciona com AppImage | Etapa 10 |
| Atalho global no Wayland | O plugin do Tauri só cobre X11 | Comando `lume --toggle` para vincular no ambiente gráfico |
