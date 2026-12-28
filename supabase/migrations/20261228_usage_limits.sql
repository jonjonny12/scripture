-- Daily limits, so nobody can run up the AI, storage or sign-up bill, and a secret for the sync job.
-- Safe to run more than once. Apply this BEFORE deploying the "social" function that uses it.

/* ---------- Daily counters (days are UTC). who = a user id or an invite code; who = '' is the whole app ---------- */
create table if not exists public.usage_daily (
  kind text not null,
  day date not null,
  who text not null,
  used bigint not null default 0 check (used >= 0),
  primary key (kind, day, who)
);
alter table public.usage_daily enable row level security;
revoke all on public.usage_daily from public, anon, authenticated, service_role; -- only the functions below touch it

create table if not exists public.usage_cooldowns (
  kind text not null,
  who text not null,
  at timestamptz not null default now(),
  primary key (kind, who)
);
alter table public.usage_cooldowns enable row level security;
revoke all on public.usage_cooldowns from public, anon, authenticated, service_role;

-- Takes an amount from today's allowance for one person and for the whole app, both or neither.
-- Calls for the same kind take turns (the lock), so many at once can't slip past a limit.
-- Returns {ok:true, left, day} or {ok:false, hit:'person'|'app'}.
create or replace function public.reserve_usage(p_kind text, p_who text, p_amount bigint, p_person_max bigint, p_app_max bigint default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare d date; mine bigint; everyone bigint;
begin
  if coalesce(p_kind, '') = '' or coalesce(p_who, '') = '' or p_amount is null or p_amount <= 0 or p_person_max is null then
    raise exception 'reserve_usage: bad arguments';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('usage:' || p_kind, 0));
  d := (clock_timestamp() at time zone 'utc')::date;
  select coalesce(max(u.used) filter (where u.who = p_who), 0), coalesce(max(u.used) filter (where u.who = ''), 0)
    into mine, everyone
    from public.usage_daily u where u.kind = p_kind and u.day = d and u.who in (p_who, '');
  if mine + p_amount > p_person_max then return jsonb_build_object('ok', false, 'hit', 'person'); end if;
  if p_app_max is not null and everyone + p_amount > p_app_max then return jsonb_build_object('ok', false, 'hit', 'app'); end if;
  insert into public.usage_daily as u (kind, day, who, used)
    values (p_kind, d, p_who, p_amount), (p_kind, d, '', p_amount)
    on conflict (kind, day, who) do update set used = u.used + excluded.used;
  return jsonb_build_object('ok', true, 'left', p_person_max - mine - p_amount, 'day', d);
end $$;

-- Gives an amount back when the work failed. p_day is the day reserve_usage returned, so midnight doesn't matter.
create or replace function public.refund_usage(p_kind text, p_who text, p_amount bigint, p_day date)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare give bigint;
begin
  if coalesce(p_who, '') = '' or p_amount is null or p_amount <= 0 then raise exception 'refund_usage: bad arguments'; end if;
  perform pg_advisory_xact_lock(hashtextextended('usage:' || p_kind, 0));
  select least(u.used, p_amount) into give from public.usage_daily u where u.kind = p_kind and u.day = p_day and u.who = p_who;
  if give is null then return; end if;
  update public.usage_daily u set used = greatest(0, u.used - give) where u.kind = p_kind and u.day = p_day and u.who in (p_who, '');
end $$;

-- True at most once every p_seconds for the same person and kind.
create or replace function public.claim_cooldown(p_kind text, p_who text, p_seconds int)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
begin
  insert into public.usage_cooldowns as c (kind, who, at) values (p_kind, p_who, clock_timestamp())
    on conflict (kind, who) do update set at = excluded.at where c.at <= excluded.at - make_interval(secs => p_seconds);
  return found;
end $$;

revoke all on function public.reserve_usage(text, text, bigint, bigint, bigint) from public, anon, authenticated;
revoke all on function public.refund_usage(text, text, bigint, date) from public, anon, authenticated;
revoke all on function public.claim_cooldown(text, text, int) from public, anon, authenticated;
grant execute on function public.reserve_usage(text, text, bigint, bigint, bigint) to service_role;
grant execute on function public.refund_usage(text, text, bigint, date) to service_role;
grant execute on function public.claim_cooldown(text, text, int) to service_role;

-- Count what already happened today (pictures and sign-ups), so today's allowances start right.
insert into public.usage_daily (kind, day, who, used)
select 'avatar', (now() at time zone 'utc')::date, coalesce(g.creator_id::text, ''), count(*)
  from public.avatar_gens g where g.created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'
  group by grouping sets ((g.creator_id), ()) having count(*) > 0
on conflict do nothing;
insert into public.usage_daily (kind, day, who, used)
select 'signup', (now() at time zone 'utc')::date, coalesce(p.invited_with, ''), count(*)
  from public.profiles p where p.invited_with <> '' and p.created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'
  group by grouping sets ((p.invited_with), ()) having count(*) > 0
on conflict do nothing;

/* ---------- Sign-ups: 50 a day per invite code, 100 a day in all. Same as before otherwise. ---------- */
-- The count is part of the sign-up itself: if the sign-up fails for any reason, it isn't counted.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare c text := upper(trim(coalesce(new.raw_user_meta_data->>'invite', '')));
begin
  if exists (select 1 from public.profiles) then
    if c = '' or not exists (select 1 from public.invite_codes where code = c and not disabled and (max_uses is null or uses < max_uses)) then
      raise exception 'INVITE_REQUIRED';
    end if;
    if not (public.reserve_usage('signup', c, 1, 50, 100)->>'ok')::boolean then -- keep the numbers the same in signup_full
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

-- For the sign-up screen: 'code' or 'app' when that limit is reached today, otherwise null.
-- Codes that don't work always give null, so this says nothing about them that invite_ok doesn't.
create or replace function public.signup_full(c text) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when not public.invite_ok(c) then null
    when exists (select 1 from public.usage_daily where kind = 'signup' and day = (now() at time zone 'utc')::date and who = upper(trim(c)) and used >= 50) then 'code'
    when exists (select 1 from public.usage_daily where kind = 'signup' and day = (now() at time zone 'utc')::date and who = '' and used >= 100) then 'app'
  end;
$$;
revoke all on function public.signup_full(text) from public, authenticated;
grant execute on function public.signup_full(text) to anon;

/* ---------- Files sent straight to Supabase Storage: 60 a day in "media" and 20 in "avatars" per person ---------- */
-- Runs inside Storage's own save, so an upload that is refused or fails is undone along with its count.
-- Deleting a file doesn't give the upload back. Files saved by our own functions have no owner and aren't counted.
insert into public.usage_daily (kind, day, who, used)
select o.bucket_id || '_files', (now() at time zone 'utc')::date, coalesce(o.owner_id, ''), count(*)
  from storage.objects o where o.bucket_id in ('media', 'avatars') and o.owner_id <> '' and o.created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'
  group by grouping sets ((o.bucket_id, o.owner_id), (o.bucket_id))
on conflict do nothing;
create or replace function public.limit_storage_uploads() returns trigger
language plpgsql security definer set search_path = '' as $$
declare most int := case new.bucket_id when 'media' then 60 else 20 end;
begin
  if not (public.reserve_usage(new.bucket_id || '_files', new.owner_id, 1, most)->>'ok')::boolean then
    raise exception 'You can upload up to % files a day here. Try again tomorrow.', most using errcode = '42501'; -- Storage passes this message on
  end if;
  return null;
end $$;
revoke all on function public.limit_storage_uploads() from public, anon, authenticated;
-- To switch it off: drop trigger scripture_limit_uploads on storage.objects;
create or replace trigger scripture_limit_uploads after insert on storage.objects
  for each row when (new.bucket_id in ('media', 'avatars') and new.owner_id <> '')
  execute function public.limit_storage_uploads();

/* ---------- The sync job's secret: made here, kept in Vault, never shown ---------- */
do $$ begin
  if not exists (select 1 from vault.secrets where name = 'scripture_sync_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'scripture_sync_secret', 'Sent by the sync jobs, checked by the social function');
  end if;
end $$;
create or replace function public.sync_secret() returns text
language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'scripture_sync_secret';
$$;
revoke all on function public.sync_secret() from public, anon, authenticated;
grant execute on function public.sync_secret() to service_role;

-- Same two jobs, same times. They look the secret up each time they run. The old function ignores the extra header.
select cron.schedule('scripture-sync', '7 * * * *', $job$
  select net.http_post(
    url := 'https://djfpfukzxqnpvephoihj.supabase.co/functions/v1/social/sync',
    headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', 'sb_publishable_sDr6r76cxNRETiYbIh1GPw_Lv_kow2h', 'x-sync-secret', public.sync_secret()),
    body := '{}'::jsonb)
$job$);
select cron.schedule('scripture-match', '*/10 * * * *', $job$
  select net.http_post(
    url := 'https://djfpfukzxqnpvephoihj.supabase.co/functions/v1/social/sync',
    headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', 'sb_publishable_sDr6r76cxNRETiYbIh1GPw_Lv_kow2h', 'x-sync-secret', public.sync_secret()),
    body := '{}'::jsonb)
$job$);

-- Old counters aren't needed
select cron.schedule('scripture-prune-usage', '23 4 * * *', $job$
  with a as (delete from public.usage_daily where day < (now() at time zone 'utc')::date - 7)
  delete from public.usage_cooldowns where at < now() - interval '1 day'
$job$);

notify pgrst, 'reload schema';
