-- Ominichat: estrutura inicial (empresas, agentes, conversas, registro).
-- Rodar uma vez no SQL Editor do Supabase.
--
-- Segurança: RLS ligado em todas as tabelas e NENHUMA política para anon/authenticated,
-- ou seja, pela API pública ninguém lê nem grava nada. Só o servidor acessa, com a chave
-- service_role (que ignora o RLS). As políticas por empresa entram junto com o login (etapa 4).
-- Nada aqui guarda texto de conversa no registro; o histórico curto (já mascarado) fica em
-- conversas.historico e é apagado ao transferir ou após 24 h sem mensagens.

create extension if not exists pgcrypto;

-- Empresas (white label). A segurança (alertas de crise) é da empresa, não do agente.
create table public.empresas (
  id uuid primary key default gen_random_uuid(),
  nome text not null,
  alert_user_ids text not null default '',
  crisis_transfer_user_id text not null default '',
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);

-- Agentes de IA de cada empresa.
create table public.agentes (
  id uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references public.empresas(id) on delete cascade,
  nome text not null,
  ativo boolean not null default true,
  modelo text not null,
  raciocinio text not null default '',
  comportamento text not null,
  msg_transferencia text not null,
  msg_falha text not null,
  texto_botao text not null,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create index on public.agentes (empresa_id);

-- Canais Abertos de cada agente. Um canal tem no máximo um agente por empresa.
create table public.agente_canais (
  empresa_id uuid not null references public.empresas(id) on delete cascade,
  linha_id text not null,
  agente_id uuid not null references public.agentes(id) on delete cascade,
  primary key (empresa_id, linha_id)
);
create index on public.agente_canais (agente_id);

-- Estado de cada conversa do Bitrix (com o bot, com uma pessoa ou em crise).
create table public.conversas (
  empresa_id uuid not null references public.empresas(id) on delete cascade,
  chat_id text not null,
  agente_id uuid references public.agentes(id) on delete set null,
  modo text not null default 'bot' check (modo in ('bot', 'human', 'crisis')),
  historico jsonb not null default '[]'::jsonb,
  desde timestamptz,
  crise_em timestamptz,
  atualizado_em timestamptz not null default now(),
  primary key (empresa_id, chat_id)
);

-- Mensagens já processadas (o Bitrix pode reenviar o mesmo aviso).
create table public.mensagens_vistas (
  empresa_id uuid not null references public.empresas(id) on delete cascade,
  chave text not null,
  visto_em timestamptz not null default now(),
  primary key (empresa_id, chave)
);
create index on public.mensagens_vistas (visto_em);

-- Registro do que o bot fez e das alterações na tela. Sem texto de conversa nem telefone.
create table public.registro (
  id bigint generated always as identity primary key,
  empresa_id uuid not null references public.empresas(id) on delete cascade,
  agente_id uuid references public.agentes(id) on delete set null,
  data timestamptz not null default now(),
  dados jsonb not null
);
create index on public.registro (empresa_id, data desc);

-- RLS em tudo, sem políticas públicas.
alter table public.empresas enable row level security;
alter table public.agentes enable row level security;
alter table public.agente_canais enable row level security;
alter table public.conversas enable row level security;
alter table public.mensagens_vistas enable row level security;
alter table public.registro enable row level security;

-- Acesso só para o servidor (service_role). anon e authenticated não recebem nada.
revoke all on public.empresas, public.agentes, public.agente_canais, public.conversas,
  public.mensagens_vistas, public.registro from anon, authenticated;
grant select, insert, update, delete on public.empresas, public.agentes, public.agente_canais,
  public.conversas, public.mensagens_vistas, public.registro to service_role;
grant usage, select on sequence public.registro_id_seq to service_role;

-- Limpeza: mensagens vistas há mais de 7 dias e históricos parados há mais de 24 h.
-- Chamada pelo servidor de tempos em tempos (rpc limpar_dados).
create or replace function public.limpar_dados() returns void
language sql security definer set search_path = public as $$
  delete from public.mensagens_vistas where visto_em < now() - interval '7 days';
  update public.conversas set historico = '[]'::jsonb
    where historico <> '[]'::jsonb and atualizado_em < now() - interval '24 hours';
$$;
revoke all on function public.limpar_dados() from public, anon, authenticated;
grant execute on function public.limpar_dados() to service_role;
