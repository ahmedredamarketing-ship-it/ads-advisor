create schema if not exists private;

create table public.team_members (
  email text primary key check (email = lower(email)),
  role text not null default 'buyer' check (role in ('admin', 'leader', 'buyer')),
  display_name text,
  created_at timestamptz not null default now()
);

create or replace function private.current_email() returns text
language sql stable set search_path = '' as $$
  select lower(coalesce(auth.jwt() ->> 'email', ''))
$$;

create or replace function private.team_role() returns text
language sql stable security definer set search_path = '' as $$
  select role from public.team_members where email = private.current_email()
$$;

revoke all on function private.team_role() from public;
grant usage on schema private to authenticated;
grant execute on function private.team_role() to authenticated;
grant execute on function private.current_email() to authenticated;

create table public.clients (
  key text primary key check (key ~ '^[a-z0-9_]+$'),
  name text not null,
  target_sales numeric not null default 15000 check (target_sales >= 0),
  target_roas numeric not null default 3 check (target_roas >= 0),
  active boolean not null default true,
  sort_order int not null default 100,
  notes text,
  updated_at timestamptz not null default now(),
  updated_by text
);

create table public.ad_accounts (
  id bigint generated always as identity primary key,
  client_key text not null references public.clients(key) on update cascade on delete cascade,
  platform text not null check (platform in ('meta', 'tiktok', 'snap', 'google')),
  account_id text not null,
  label text,
  unique (platform, account_id)
);
create index ad_accounts_client_idx on public.ad_accounts (client_key);

create table public.todos (
  item_id text primary key,
  status text not null check (status in ('open', 'done', 'rejected')),
  client_key text references public.clients(key) on update cascade on delete set null,
  platform text,
  entity text,
  action text,
  updated_by text not null default private.current_email(),
  updated_at timestamptz not null default now()
);
create index todos_client_idx on public.todos (client_key);

create table public.todo_events (
  id bigint generated always as identity primary key,
  item_id text not null,
  status text not null,
  client_key text,
  platform text,
  entity text,
  action text,
  actor text,
  created_at timestamptz not null default now()
);
create index todo_events_client_time_idx on public.todo_events (client_key, created_at desc);

create table public.windsor_cache (
  cache_key text primary key,
  rows jsonb not null,
  fetched_at timestamptz not null default now()
);

create or replace function private.todos_stamp() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.updated_by := private.current_email();
  new.updated_at := now();
  insert into public.todo_events (item_id, status, client_key, platform, entity, action, actor)
  values (new.item_id, new.status, new.client_key, new.platform, new.entity, new.action, new.updated_by);
  return new;
end $$;
revoke all on function private.todos_stamp() from public;
create trigger todos_stamp before insert or update on public.todos
for each row execute function private.todos_stamp();

create or replace function private.clients_stamp() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_by := private.current_email();
  new.updated_at := now();
  return new;
end $$;
create trigger clients_stamp before update on public.clients
for each row execute function private.clients_stamp();

alter table public.team_members enable row level security;
alter table public.clients enable row level security;
alter table public.ad_accounts enable row level security;
alter table public.todos enable row level security;
alter table public.todo_events enable row level security;
alter table public.windsor_cache enable row level security;

revoke all on public.team_members, public.clients, public.ad_accounts, public.todos, public.todo_events, public.windsor_cache from anon;
revoke all on public.windsor_cache from authenticated;
revoke all on public.todos, public.todo_events from authenticated;
grant select, insert, update, delete on public.team_members, public.clients, public.ad_accounts to authenticated;
grant select, insert, update on public.todos to authenticated;
grant select on public.todo_events to authenticated;

create policy "members read team" on public.team_members for select to authenticated
  using ((select private.team_role()) is not null);
create policy "admins insert team" on public.team_members for insert to authenticated
  with check ((select private.team_role()) = 'admin');
create policy "admins update team" on public.team_members for update to authenticated
  using ((select private.team_role()) = 'admin') with check ((select private.team_role()) = 'admin');
create policy "admins delete team" on public.team_members for delete to authenticated
  using ((select private.team_role()) = 'admin');

create policy "members read clients" on public.clients for select to authenticated
  using ((select private.team_role()) is not null);
create policy "leaders edit clients" on public.clients for update to authenticated
  using ((select private.team_role()) in ('admin', 'leader'))
  with check ((select private.team_role()) in ('admin', 'leader'));
create policy "admins add clients" on public.clients for insert to authenticated
  with check ((select private.team_role()) = 'admin');
create policy "admins delete clients" on public.clients for delete to authenticated
  using ((select private.team_role()) = 'admin');

create policy "members read accounts" on public.ad_accounts for select to authenticated
  using ((select private.team_role()) is not null);
create policy "admins insert accounts" on public.ad_accounts for insert to authenticated
  with check ((select private.team_role()) = 'admin');
create policy "admins update accounts" on public.ad_accounts for update to authenticated
  using ((select private.team_role()) = 'admin') with check ((select private.team_role()) = 'admin');
create policy "admins delete accounts" on public.ad_accounts for delete to authenticated
  using ((select private.team_role()) = 'admin');

create policy "members read todos" on public.todos for select to authenticated
  using ((select private.team_role()) is not null);
create policy "members add todos" on public.todos for insert to authenticated
  with check ((select private.team_role()) is not null);
create policy "members update todos" on public.todos for update to authenticated
  using ((select private.team_role()) is not null) with check ((select private.team_role()) is not null);

create policy "members read audit" on public.todo_events for select to authenticated
  using ((select private.team_role()) is not null);

alter publication supabase_realtime add table public.todos, public.clients;
