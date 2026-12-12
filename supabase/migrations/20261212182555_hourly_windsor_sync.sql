-- Shared token so only pg_cron can trigger Windsor refreshes. Service role only (RLS on, no policies, no grants).
create table public.sync_config (
  id int primary key default 1 check (id = 1),
  token text not null default encode(gen_random_bytes(32), 'hex')
);
alter table public.sync_config enable row level security;
revoke all on public.sync_config from anon, authenticated;
insert into public.sync_config default values;

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Fire one refresh request per linked ad account of an active client (requests run in parallel).
create or replace function private.queue_windsor_sync() returns int
language plpgsql security definer set search_path = '' as $$
declare
  tok text;
  n int := 0;
  a record;
begin
  select token into tok from public.sync_config where id = 1;
  for a in
    select distinct aa.platform, aa.account_id
    from public.ad_accounts aa join public.clients c on c.key = aa.client_key
    where c.active and aa.platform in ('meta', 'tiktok', 'snap')
  loop
    perform net.http_post(
      url := 'https://cqpuclvxxdopwusqsbti.supabase.co/functions/v1/ads-api',
      body := jsonb_build_object('action', 'sync', 'platform', a.platform, 'account_id', a.account_id),
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-token', tok),
      timeout_milliseconds := 150000
    );
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function private.queue_windsor_sync() from public, anon, authenticated;

select cron.schedule('windsor-hourly-sync', '7 * * * *', $$select private.queue_windsor_sync()$$);
