create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  name text not null,
  password_hash text not null,
  role text not null check (role in ('admin', 'user')),
  active boolean not null default true,
  must_change_password boolean not null default true,
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);

create table access_keys (
  id uuid primary key default gen_random_uuid(),
  label text not null,
  prefix text not null,
  key_hash bytea not null unique,
  -- Nulo: a chave serve a qualquer usuário ativo.
  user_id uuid references users (id) on delete cascade,
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);
create index on access_keys (user_id);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash bytea not null unique,
  user_id uuid not null references users (id) on delete cascade,
  kind text not null check (kind in ('app', 'admin')),
  access_key_id uuid references access_keys (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check ((kind = 'app') = (access_key_id is not null))
);
create index on sessions (user_id);
create index on sessions (expires_at);

-- Sem chave estrangeira: o registro sobrevive à exclusão do usuário.
create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor_id uuid,
  actor_email text,
  action text not null,
  target text,
  detail jsonb not null default '{}',
  ip inet
);
create index on audit_log (action, id desc);

create function audit_log_is_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'audit_log aceita apenas insercao';
end $$;
create trigger audit_log_append_only
  before update or delete or truncate on audit_log
  for each statement execute function audit_log_is_append_only();
