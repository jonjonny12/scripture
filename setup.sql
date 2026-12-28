-- Scripture: database setup
-- Paste this whole file into Supabase → SQL Editor → New query → Run.
-- Safe to run more than once.

-- ---------- Profiles (one per account) ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text unique not null check (username ~ '^[a-z0-9_]{3,20}$'),
  display_name text,
  role text not null default 'creator' check (role in ('admin','creator')),
  created_at timestamptz not null default now()
);

-- Who is an admin? (used by the rules below)
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

-- When someone signs up, make their profile. The very first account becomes the admin.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, username, display_name, role)
  values (
    new.id,
    lower(new.raw_user_meta_data->>'username'),
    coalesce(new.raw_user_meta_data->>'display_name', new.raw_user_meta_data->>'username'),
    case when exists (select 1 from public.profiles where role = 'admin') then 'creator' else 'admin' end
  );
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Lets the sign-up screen check if a username is free (without exposing anything else)
create or replace function public.username_taken(u text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where username = lower(u));
$$;
grant execute on function public.username_taken(text) to anon, authenticated;

alter table public.profiles enable row level security;
drop policy if exists "profiles read" on public.profiles;
create policy "profiles read" on public.profiles for select to authenticated using (true);
drop policy if exists "profiles update own" on public.profiles;
create policy "profiles update own" on public.profiles for update to authenticated
  using (id = auth.uid() or public.is_admin()) with check (id = auth.uid() or public.is_admin());
-- People can only change their display name themselves (not their role or username)
revoke update on public.profiles from authenticated;
grant update (display_name) on public.profiles to authenticated;

-- Admin can promote/demote people
create or replace function public.set_role(target uuid, new_role text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only admins can change roles'; end if;
  if new_role not in ('admin','creator') then raise exception 'Bad role'; end if;
  update public.profiles set role = new_role where id = target;
end $$;
grant execute on function public.set_role(uuid, text) to authenticated;

-- ---------- Scripts ----------
create table if not exists public.scripts (
  id uuid primary key default gen_random_uuid(),
  cat text not null check (cat in ('kalshi','fomo','political')),
  title text,
  body text,
  media jsonb not null default '[]'::jsonb,
  created_by uuid references public.profiles(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz
);
alter table public.scripts enable row level security;
drop policy if exists "scripts read" on public.scripts;
create policy "scripts read" on public.scripts for select to authenticated using (true);
drop policy if exists "scripts admin write" on public.scripts;
create policy "scripts admin write" on public.scripts for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ---------- PnL (fees / CPA) ----------
create table if not exists public.pnl_entries (
  id uuid primary key default gen_random_uuid(),
  day date not null,
  source text not null check (char_length(source) between 1 and 40),
  amount numeric(12,2) not null check (amount >= 0),
  note text,
  creator_id uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists pnl_day_idx on public.pnl_entries(day);
alter table public.pnl_entries enable row level security;
-- Private: each creator sees only their own; admins see everyone's
drop policy if exists "pnl read" on public.pnl_entries;
create policy "pnl read" on public.pnl_entries for select to authenticated
  using (creator_id = auth.uid() or public.is_admin());
-- Creators add/remove their own entries; the admin can do anyone's
drop policy if exists "pnl insert" on public.pnl_entries;
create policy "pnl insert" on public.pnl_entries for insert to authenticated
  with check (creator_id = auth.uid() or public.is_admin());
drop policy if exists "pnl update" on public.pnl_entries;
create policy "pnl update" on public.pnl_entries for update to authenticated
  using (creator_id = auth.uid() or public.is_admin()) with check (creator_id = auth.uid() or public.is_admin());
drop policy if exists "pnl delete" on public.pnl_entries;
create policy "pnl delete" on public.pnl_entries for delete to authenticated
  using (creator_id = auth.uid() or public.is_admin());

-- ---------- Live updates ----------
do $$ begin
  begin alter publication supabase_realtime add table public.scripts; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.pnl_entries; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.profiles; exception when duplicate_object then null; end;
end $$;

-- ---------- Photo / video storage (original quality, 50 MB per file) ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('media', 'media', true, 52428800)
on conflict (id) do update set public = true, file_size_limit = 52428800;

drop policy if exists "media admin upload" on storage.objects;
create policy "media admin upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and public.is_admin());
drop policy if exists "media admin delete" on storage.objects;
create policy "media admin delete" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and public.is_admin());

-- ---------- Table access for signed-in users (rules above still apply) ----------
grant usage on schema public to authenticated;
grant select on public.profiles to authenticated;
grant update (display_name) on public.profiles to authenticated;
grant select, insert, update, delete on public.scripts to authenticated;
grant select, insert, update, delete on public.pnl_entries to authenticated;

-- ---------- Profile pictures ----------
alter table public.profiles add column if not exists avatar_url text;
grant update (display_name, avatar_url) on public.profiles to authenticated;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = true, file_size_limit = 5242880;
drop policy if exists "avatar upload own" on storage.objects;
create policy "avatar upload own" on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "avatar delete own" on storage.objects;
create policy "avatar delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------- Leaderboard: scripts used + views ----------
-- Scripts used by each creator (one mark per script per creator)
create table if not exists public.script_uses (
  script_id uuid not null references public.scripts(id) on delete cascade,
  creator_id uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  used_at timestamptz not null default now(),
  primary key (script_id, creator_id)
);
alter table public.script_uses enable row level security;
drop policy if exists "uses read" on public.script_uses;
create policy "uses read" on public.script_uses for select to authenticated using (true);
drop policy if exists "uses add own" on public.script_uses;
create policy "uses add own" on public.script_uses for insert to authenticated with check (creator_id = auth.uid());
drop policy if exists "uses remove own" on public.script_uses;
create policy "uses remove own" on public.script_uses for delete to authenticated using (creator_id = auth.uid() or public.is_admin());
grant select, insert, delete on public.script_uses to authenticated;
-- Views: filled in later by the connected-accounts tracker (creators can't edit it)
alter table public.profiles add column if not exists views bigint;
do $$ begin
  begin alter publication supabase_realtime add table public.script_uses; exception when duplicate_object then null; end;
end $$;

-- ---------- Linked social accounts (many per creator) ----------
create table if not exists public.social_accounts (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  platform text not null check (platform in ('tiktok','instagram','facebook')),
  handle text not null check (char_length(handle) between 1 and 60),
  external_id text,
  status text not null default 'pending' check (status in ('pending','connected','error')),
  created_at timestamptz not null default now(),
  unique (platform, handle)
);
alter table public.social_accounts enable row level security;
drop policy if exists "accounts read" on public.social_accounts;
create policy "accounts read" on public.social_accounts for select to authenticated using (true);
drop policy if exists "accounts add own" on public.social_accounts;
create policy "accounts add own" on public.social_accounts for insert to authenticated with check (creator_id = auth.uid() or public.is_admin());
drop policy if exists "accounts remove own" on public.social_accounts;
create policy "accounts remove own" on public.social_accounts for delete to authenticated using (creator_id = auth.uid() or public.is_admin());
grant select, insert, delete on public.social_accounts to authenticated;

-- ---------- Tracked posts (filled by the hourly tracker, or added by hand) ----------
create table if not exists public.posts (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  account_id uuid references public.social_accounts(id) on delete set null,
  platform text not null check (platform in ('tiktok','instagram','facebook')),
  external_id text,
  url text not null check (url ~ '^https://'),
  caption text,
  cover_url text,
  category text check (category in ('kalshi','fomo','political')),
  script_id uuid references public.scripts(id) on delete set null,
  views bigint, likes bigint, comments bigint, shares bigint,
  posted_at timestamptz,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (platform, url)
);
create index if not exists posts_creator_idx on public.posts(creator_id);
create index if not exists posts_script_idx on public.posts(script_id);
alter table public.posts enable row level security;
drop policy if exists "posts read" on public.posts;
create policy "posts read" on public.posts for select to authenticated using (true);
drop policy if exists "posts add own" on public.posts;
create policy "posts add own" on public.posts for insert to authenticated with check (creator_id = auth.uid() or public.is_admin());
drop policy if exists "posts edit own" on public.posts;
create policy "posts edit own" on public.posts for update to authenticated using (creator_id = auth.uid() or public.is_admin()) with check (creator_id = auth.uid() or public.is_admin());
drop policy if exists "posts remove own" on public.posts;
create policy "posts remove own" on public.posts for delete to authenticated using (creator_id = auth.uid() or public.is_admin());
grant select, insert, update, delete on public.posts to authenticated;

do $$ begin
  begin alter publication supabase_realtime add table public.posts; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.social_accounts; exception when duplicate_object then null; end;
end $$;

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

-- Server (Edge Function) access to all app tables
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;

-- Hidden accounts (e.g. the admin account) don't appear in lists or the leaderboard
alter table public.profiles add column if not exists hidden boolean not null default false;

-- Everyone can add scripts; creators edit/delete only their own (admins can edit any)
drop policy if exists "scripts admin write" on public.scripts;
drop policy if exists "scripts insert" on public.scripts;
create policy "scripts insert" on public.scripts for insert to authenticated with check (created_by = auth.uid());
drop policy if exists "scripts update own" on public.scripts;
create policy "scripts update own" on public.scripts for update to authenticated using (created_by = auth.uid() or public.is_admin()) with check (created_by = auth.uid() or public.is_admin());
drop policy if exists "scripts delete own" on public.scripts;
create policy "scripts delete own" on public.scripts for delete to authenticated using (created_by = auth.uid() or public.is_admin());
drop policy if exists "media admin upload" on storage.objects;
drop policy if exists "media upload" on storage.objects;
create policy "media upload" on storage.objects for insert to authenticated with check (bucket_id = 'media');
drop policy if exists "media admin delete" on storage.objects;
drop policy if exists "media delete own" on storage.objects;
create policy "media delete own" on storage.objects for delete to authenticated using (bucket_id = 'media' and (owner = auth.uid() or public.is_admin()));

-- View history so we can show views gained in the last 24h / 7d / 30d
create table if not exists public.post_snapshots (
  post_id uuid not null references public.posts(id) on delete cascade,
  at timestamptz not null,
  views bigint,
  primary key (post_id, at)
);
alter table public.post_snapshots enable row level security;
drop policy if exists "snapshots read" on public.post_snapshots;
create policy "snapshots read" on public.post_snapshots for select to authenticated using (true);
grant select on public.post_snapshots to authenticated;
grant all on public.post_snapshots to service_role;

-- Every time a post's views are saved, record an hourly snapshot
create or replace function public.snap_post_views() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.views is not null and (tg_op = 'INSERT' or new.views is distinct from old.views) then
    insert into public.post_snapshots (post_id, at, views) values (new.id, date_trunc('hour', now()), new.views)
    on conflict (post_id, at) do update set views = excluded.views;
  end if;
  return new;
end $$;
drop trigger if exists posts_snap_views on public.posts;
create trigger posts_snap_views after insert or update of views on public.posts for each row execute function public.snap_post_views();

-- Starting point for posts we already have
insert into public.post_snapshots (post_id, at, views)
select id, date_trunc('hour', now()), views from public.posts where views is not null
on conflict do nothing;

-- Views gained since a time. Posts published after that time count all their views.
create or replace function public.post_gains(since timestamptz)
returns table (post_id uuid, gain bigint) language sql stable security invoker set search_path = public as $$
  select p.id,
    case when p.posted_at is not null and p.posted_at >= since then coalesce(p.views, 0)
    else greatest(coalesce(p.views, 0) - coalesce(
      (select s.views from public.post_snapshots s where s.post_id = p.id and s.at <= since order by s.at desc limit 1),
      (select s.views from public.post_snapshots s where s.post_id = p.id order by s.at asc limit 1),
      p.views, 0), 0)
    end
  from public.posts p;
$$;
grant execute on function public.post_gains(timestamptz) to authenticated;

-- Keep 45 days of history
do $$ begin perform cron.unschedule('scripture-prune-snapshots'); exception when others then null; end $$;
select cron.schedule('scripture-prune-snapshots', '17 4 * * *', $job$ delete from public.post_snapshots where at < now() - interval '45 days' $job$);

-- Auto-link: remembers whether a video's script was matched automatically or picked by a person
alter table public.posts add column if not exists link_source text check (link_source in ('auto','manual'));

-- Lifestyle category (scripts + tracked posts tagged #lifestyle)
alter table public.scripts drop constraint if exists scripts_cat_check;
alter table public.scripts add constraint scripts_cat_check check (cat in ('kalshi','fomo','political','lifestyle'));
alter table public.posts drop constraint if exists posts_category_check;
alter table public.posts add constraint posts_category_check check (category in ('kalshi','fomo','political','lifestyle'));

-- Political auto-link by picture
alter table public.scripts add column if not exists ref_desc text;
alter table public.scripts add column if not exists ref_src text;
alter table public.posts add column if not exists match_checked_at timestamptz;
alter table public.posts add column if not exists suggested_script uuid references public.scripts(id) on delete set null;

-- Every 10 minutes: run the sync endpoint so picture matching keeps moving (accounts themselves still refresh ~hourly)
select cron.schedule('scripture-match', '*/10 * * * *', $$select net.http_post(url := 'https://djfpfukzxqnpvephoihj.supabase.co/functions/v1/social/sync', headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', 'sb_publishable_sDr6r76cxNRETiYbIh1GPw_Lv_kow2h', 'x-sync-secret', public.sync_secret()), body := '{}'::jsonb)$$);

-- Onboarding: steps editable by admins (app_config), each creator's progress on their profile
create table if not exists public.app_config (key text primary key, value jsonb not null, updated_at timestamptz not null default now(), updated_by uuid references public.profiles(id) on delete set null);
alter table public.app_config enable row level security;
drop policy if exists "config read" on public.app_config;
create policy "config read" on public.app_config for select to authenticated using (true);
drop policy if exists "config admin write" on public.app_config;
create policy "config admin write" on public.app_config for all to authenticated using (public.is_admin()) with check (public.is_admin());
grant select, insert, update, delete on public.app_config to authenticated;
grant all on public.app_config to service_role;
alter table public.profiles add column if not exists onboarding jsonb;
grant update (display_name, avatar_url, onboarding) on public.profiles to authenticated;

-- Pro profile pictures: one row per picture made (daily limit + cost tracking)
create table if not exists public.avatar_gens (id bigserial primary key, creator_id uuid not null references public.profiles(id) on delete cascade, path text, created_at timestamptz not null default now());
alter table public.avatar_gens enable row level security;
drop policy if exists "avatar gens own" on public.avatar_gens;
create policy "avatar gens own" on public.avatar_gens for select to authenticated using (creator_id = auth.uid() or public.is_admin());
grant select on public.avatar_gens to authenticated;
grant all on public.avatar_gens to service_role;
grant usage, select on sequence public.avatar_gens_id_seq to service_role;

-- Videos added by link when the creator forgot the hashtag
create table if not exists public.post_overrides (id bigserial primary key, creator_id uuid not null references public.profiles(id) on delete cascade, platform text not null, ref text not null, category text not null check (category in ('kalshi','fomo','political','lifestyle')), created_at timestamptz not null default now(), unique (creator_id, platform, ref));
alter table public.post_overrides enable row level security;
drop policy if exists "overrides own" on public.post_overrides;
create policy "overrides own" on public.post_overrides for select to authenticated using (creator_id = auth.uid() or public.is_admin());
grant select on public.post_overrides to authenticated;
grant all on public.post_overrides to service_role;
grant usage, select on sequence public.post_overrides_id_seq to service_role;

-- Invite codes: new accounts need a valid code (checked by the sign-up trigger, so it can't be skipped)
create table if not exists public.invite_codes (code text primary key, created_by uuid references public.profiles(id) on delete set null, note text, max_uses int, uses int not null default 0, disabled boolean not null default false, created_at timestamptz not null default now());
alter table public.invite_codes enable row level security;
drop policy if exists "codes read" on public.invite_codes;
create policy "codes read" on public.invite_codes for select to authenticated using (true);
drop policy if exists "codes admin" on public.invite_codes;
create policy "codes admin" on public.invite_codes for all to authenticated using (public.is_admin()) with check (public.is_admin());
grant select, insert, update, delete on public.invite_codes to authenticated;
grant all on public.invite_codes to service_role;
alter table public.profiles add column if not exists invited_with text;
create or replace function public.invite_ok(c text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.invite_codes where code = upper(trim(c)) and not disabled and (max_uses is null or uses < max_uses));
$$;
grant execute on function public.invite_ok(text) to anon, authenticated;
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare c text := upper(trim(coalesce(new.raw_user_meta_data->>'invite', '')));
begin
  if exists (select 1 from public.profiles) then
    if c = '' or not exists (select 1 from public.invite_codes where code = c and not disabled and (max_uses is null or uses < max_uses)) then
      raise exception 'INVITE_REQUIRED';
    end if;
    if not (public.reserve_usage('signup', c, 1, 25, 100)->>'ok')::boolean then -- keep the numbers the same in signup_full
      raise exception 'SIGNUP_LIMIT';
    end if;
    update public.invite_codes set uses = uses + 1 where code = c;
  end if;
  insert into public.profiles (id, username, display_name, role, invited_with)
  values (
    new.id,
    lower(new.raw_user_meta_data->>'username'),
    coalesce(new.raw_user_meta_data->>'display_name', new.raw_user_meta_data->>'username'),
    case when exists (select 1 from public.profiles where role = 'admin') then 'creator' else 'admin' end,
    nullif(c, '')
  );
  -- everyone gets their own invite code (their username), so sign-ups are credited to whoever shared the link
  insert into public.invite_codes (code, created_by, note)
  values (upper(replace(lower(new.raw_user_meta_data->>'username'), '_', '-')), new.id, 'personal')
  on conflict (code) do nothing;
  return new;
end $$;
-- personal codes for everyone who already has an account (not the hidden admin)
insert into public.invite_codes (code, created_by, note)
select upper(replace(username, '_', '-')), id, 'personal' from public.profiles where not hidden
on conflict (code) do nothing;

-- USQR category (scripts + tracked posts tagged #usqr)
alter table public.scripts drop constraint if exists scripts_cat_check;
alter table public.scripts add constraint scripts_cat_check check (cat in ('kalshi','fomo','political','lifestyle','usqr'));
alter table public.posts drop constraint if exists posts_category_check;
alter table public.posts add constraint posts_category_check check (category in ('kalshi','fomo','political','lifestyle','usqr'));
alter table public.post_overrides drop constraint if exists post_overrides_category_check;
alter table public.post_overrides add constraint post_overrides_category_check check (category in ('kalshi','fomo','political','lifestyle','usqr'));
-- If the onboarding was edited and saved, add USQR to its type step and tag list too
update public.app_config set value = jsonb_set(value, '{steps}', (
  select jsonb_agg(case
    when st->>'kind'='choice' and not (st->'options' @> '[{"value":"usqr"}]') then jsonb_set(st,'{options}',(st->'options') || '[{"value":"usqr","label":"USQR","desc":"USQR content"}]')
    when st->>'id'='tags' and st ? 'checklist' and not (st->'checklist' @> '["USQR → #usqr"]') then jsonb_set(st,'{checklist}',(st->'checklist') || '["USQR → #usqr"]')
    else st end order by n)
  from jsonb_array_elements(value->'steps') with ordinality as t(st,n)))
where key='onboarding' and jsonb_typeof(value->'steps')='array';

-- Hidden accounts (profiles.hidden) are only visible to admins and to the account itself
alter policy "profiles read" on public.profiles using (not coalesce(hidden,false) or id = auth.uid() or public.is_admin());

-- Referral counter in Discord (supabase/functions/referrals): each creator's own Discord invite link, and the one message it keeps updated
create table if not exists public.referral_links (profile_id uuid primary key references public.profiles(id) on delete cascade, code text not null unique, uses int not null default 0, created_at timestamptz not null default now());
create table if not exists public.referral_state (id int primary key check (id = 1), counter_channel text not null, invite_channel text not null, message_id text, last_text text, last_run timestamptz);
alter table public.referral_links enable row level security;
alter table public.referral_state enable row level security;
revoke all on public.referral_links, public.referral_state from anon, authenticated;
grant all on public.referral_links, public.referral_state to service_role;
insert into public.referral_state (id, counter_channel, invite_channel) values (1, '1585360047242874920', '1556977755869151275') on conflict (id) do nothing;
do $$ begin perform cron.unschedule('scripture-referrals'); exception when others then null; end $$;
select cron.schedule('scripture-referrals', '*/5 * * * *', $job$ select net.http_post(url := 'https://djfpfukzxqnpvephoihj.supabase.co/functions/v1/referrals', body := '{}'::jsonb, timeout_milliseconds := 25000) $job$);

-- Support tickets in Discord (supabase/functions/tickets). Full names are only readable by the function.
create table if not exists public.ticket_state (id int primary key check (id = 1), guild text not null, opener_channel text not null, category text, bot_role text, owner text, public_key text, message_id text);
create table if not exists public.tickets (id bigint generated always as identity primary key, user_id text not null, full_name text not null, channel_id text unique, status text not null default 'open' check (status in ('open','closed')), created_at timestamptz not null default now(), closed_at timestamptz);
create unique index if not exists tickets_one_open on public.tickets (user_id) where status = 'open';
alter table public.ticket_state enable row level security;
alter table public.tickets enable row level security;
revoke all on public.ticket_state, public.tickets from anon, authenticated;
grant all on public.ticket_state, public.tickets to service_role;
insert into public.ticket_state (id, guild, opener_channel) values (1, '1543834360640176178', '1585362919716298895') on conflict (id) do nothing;

-- First TikTok someone connects sets their display name, and their picture if they have none (supabase/functions/tiktok-profile)
create or replace function public.tiktok_profile_on_connect() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform net.http_post(url := 'https://djfpfukzxqnpvephoihj.supabase.co/functions/v1/tiktok-profile', body := jsonb_build_object('account_id', new.id), timeout_milliseconds := 25000);
  return null;
exception when others then return null; -- never get in the way of connecting
end $$;
revoke all on function public.tiktok_profile_on_connect() from public, anon, authenticated;
drop trigger if exists tiktok_profile_on_connect on public.social_accounts;
create trigger tiktok_profile_on_connect after insert on public.social_accounts for each row when (new.platform = 'tiktok' and new.external_id is not null) execute function public.tiktok_profile_on_connect();

-- Password reset links made by admins (supabase/functions/reset-password). Only the function can read these.
create table if not exists public.password_resets (token_hash text primary key, user_id uuid not null references public.profiles(id) on delete cascade, created_by uuid references public.profiles(id) on delete set null, created_at timestamptz not null default now(), expires_at timestamptz not null, used_at timestamptz);
alter table public.password_resets enable row level security;
revoke all on public.password_resets from anon, authenticated;
grant all on public.password_resets to service_role;
create or replace function public.end_sessions(uid uuid) returns void language sql security definer set search_path = '' as $$ delete from auth.sessions where user_id = uid $$;
revoke all on function public.end_sessions(uuid) from public, anon, authenticated;
grant execute on function public.end_sessions(uuid) to service_role;

-- News tab: updates from admins, with picture carousels. Everyone signed in can read, only admins can write.
create table if not exists public.announcements (id uuid primary key default gen_random_uuid(), title text not null check (char_length(title) between 1 and 80), body text check (char_length(body) <= 1500), media jsonb not null default '[]' check (jsonb_typeof(media) = 'array' and jsonb_array_length(media) <= 10), link_label text check (char_length(link_label) <= 30), link_url text check (link_url ~ '^https://'), created_by uuid references public.profiles(id) on delete set null, created_at timestamptz not null default now(), discord_message_id text);
alter table public.announcements enable row level security;
revoke all on public.announcements from anon;
grant select, insert, update, delete on public.announcements to authenticated;
grant all on public.announcements to service_role;
drop policy if exists "news read" on public.announcements;
create policy "news read" on public.announcements for select to authenticated using (true);
drop policy if exists "news write" on public.announcements;
create policy "news write" on public.announcements for all to authenticated using (public.is_admin()) with check (public.is_admin());
do $$ begin alter publication supabase_realtime add table public.announcements; exception when duplicate_object then null; end $$;

-- Daily limits and the sync job's secret: now run supabase/migrations/20261228_usage_limits.sql (sign-ups and syncing need it).
