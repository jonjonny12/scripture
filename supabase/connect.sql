-- Real account connections
alter table public.social_accounts add column if not exists display_name text;
alter table public.social_accounts add column if not exists avatar_url text;
alter table public.social_accounts add column if not exists synced_at timestamptz;
alter table public.social_accounts add column if not exists last_error text;
alter table public.social_accounts drop constraint if exists social_accounts_platform_handle_key;
do $$ begin
  alter table public.social_accounts add constraint social_accounts_platform_ext_key unique (platform, external_id);
exception when duplicate_object or duplicate_table then null; end $$;
do $$ begin
  alter table public.posts add constraint posts_platform_ext_key unique (platform, external_id);
exception when duplicate_object or duplicate_table then null; end $$;

-- Private tables: only the server (Edge Function) can read these
create table if not exists public.oauth_states (
  state text primary key,
  creator_id uuid not null references public.profiles(id) on delete cascade,
  platform text not null,
  created_at timestamptz not null default now()
);
alter table public.oauth_states enable row level security;
create table if not exists public.social_tokens (
  account_id uuid primary key references public.social_accounts(id) on delete cascade,
  access_token text not null,
  refresh_token text,
  expires_at timestamptz,
  refresh_expires_at timestamptz,
  scope text,
  updated_at timestamptz not null default now()
);
alter table public.social_tokens enable row level security;
revoke all on public.oauth_states from anon, authenticated;
revoke all on public.social_tokens from anon, authenticated;

-- Removing an account also removes its imported posts
create or replace function public.drop_account_posts() returns trigger language plpgsql security definer set search_path = public as $$
begin delete from public.posts where account_id = old.id; return old; end $$;
drop trigger if exists social_accounts_drop_posts on public.social_accounts;
create trigger social_accounts_drop_posts before delete on public.social_accounts for each row execute function public.drop_account_posts();

-- Hourly view sync
create extension if not exists pg_cron;
create extension if not exists pg_net;
do $$ begin perform cron.unschedule('scripture-sync'); exception when others then null; end $$;
select cron.schedule('scripture-sync', '7 * * * *', $job$
  select net.http_post(
    url := 'https://djfpfukzxqnpvephoihj.supabase.co/functions/v1/social/sync',
    headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', 'sb_publishable_sDr6r76cxNRETiYbIh1GPw_Lv_kow2h', 'x-sync-secret', public.sync_secret()),
    body := '{}'::jsonb)
$job$);
