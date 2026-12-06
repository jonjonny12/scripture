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
