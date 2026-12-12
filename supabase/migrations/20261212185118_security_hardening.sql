drop extension if exists pg_net;
create extension pg_net schema extensions;
revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
