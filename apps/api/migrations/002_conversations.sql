create extension if not exists pg_trgm;

alter table users
  add column features text[] not null default '{claude,codex,share}',
  -- Nulo: vale o padrão do servidor.
  add column cpus real check (cpus > 0),
  add column memory_mb integer check (memory_mb > 0);

create table providers (
  id text primary key,
  enabled boolean not null default true,
  models text[] not null default '{}',
  -- Nulo: o próprio CLI escolhe.
  default_model text,
  check (default_model is null or default_model = any (models))
);
-- Apelidos estáveis do Claude Code. No Codex, o administrador inclui os modelos do plano da empresa.
insert into providers (id, models) values ('claude', '{opus,sonnet,haiku}'), ('codex', '{}');

-- Só o que a tela mostra. A credencial nunca sai do container do usuário.
create table provider_accounts (
  user_id uuid not null references users (id) on delete cascade,
  provider text not null references providers (id),
  connected boolean not null,
  label text,
  checked_at timestamptz not null default now(),
  primary key (user_id, provider)
);

create table conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users (id) on delete cascade,
  provider text not null references providers (id),
  model text,
  title text not null,
  pinned boolean not null default false,
  archived boolean not null default false,
  -- Pasta de trabalho no container. Um ramo em conversa nova continua na mesma pasta.
  workspace_id uuid not null default gen_random_uuid(),
  active_leaf_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on conversations (user_id, updated_at desc);
create index on conversations using gin (title gin_trgm_ops);

create table messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations (id) on delete cascade,
  parent_id uuid references messages (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  blocks jsonb not null default '[]',
  -- Só o texto da conversa, para a busca e para refazer uma sessão perdida.
  text text not null default '',
  status text not null default 'completed' check (status in ('running', 'completed', 'stopped', 'failed')),
  error jsonb,
  -- Sessão no provider ao fim desta resposta, e se alguma outra já continuou a partir dela.
  provider_ref jsonb,
  provider_ref_used boolean not null default false,
  created_at timestamptz not null default clock_timestamp()
);
create index on messages (conversation_id);
create index on messages (parent_id);
create index on messages using gin (text gin_trgm_ops);
-- Duas respostas ao mesmo tempo na mesma conversa disputariam a mesma pasta e a mesma sessão.
create unique index messages_one_running on messages (conversation_id) where status = 'running';

alter table conversations
  add foreign key (active_leaf_id) references messages (id) on delete set null;

create table conversation_shares (
  conversation_id uuid not null references conversations (id) on delete cascade,
  user_id uuid not null references users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
create index on conversation_shares (user_id);

-- Consumo de cada execução. Continua existindo depois que a conversa é excluída.
create table runs (
  id uuid primary key,
  user_id uuid references users (id) on delete set null,
  conversation_id uuid references conversations (id) on delete set null,
  provider text not null references providers (id),
  model text,
  input_tokens bigint not null default 0,
  cached_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index on runs (user_id, started_at);
create index on runs (conversation_id);
