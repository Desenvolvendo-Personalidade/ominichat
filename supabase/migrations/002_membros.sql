-- Ominichat: quem pode entrar na tela de configuração de cada empresa (login da etapa 4).
-- Rodar uma vez no SQL Editor do Supabase, depois do 001_inicial.sql.
--
-- Os usuários ficam no Supabase Auth (Authentication → Users). Esta tabela liga cada usuário
-- a uma empresa. Mesmo padrão de segurança: RLS ligado, sem políticas públicas, só service_role.

create table public.membros (
  user_id uuid not null references auth.users(id) on delete cascade,
  empresa_id uuid not null references public.empresas(id) on delete cascade,
  papel text not null default 'admin' check (papel in ('admin')),
  criado_em timestamptz not null default now(),
  primary key (user_id, empresa_id)
);
create index on public.membros (empresa_id);

alter table public.membros enable row level security;
revoke all on public.membros from anon, authenticated;
grant select, insert, update, delete on public.membros to service_role;
