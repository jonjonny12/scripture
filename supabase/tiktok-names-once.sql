-- ONE-OFF, NOT RUN YET. Not part of setup.sql. Run by hand, once, only if Jonny says so.
-- For people who connected TikTok before it started setting their name: same rules as profileFromTikTok() in functions/social
-- (first TikTok connected, name never changed from the username, not jonnypunan1 / hidden / admin).
-- On 23 Dec 2026 this would change nobody: jonnypunan1 was the only person with TikTok connected.
-- Pictures can't be copied from SQL. Anyone missing one gets it by connecting the same TikTok again.

-- 1. Look first (changes nothing): who is still on the default name or has no picture
with first_tt as (
  select distinct on (creator_id) creator_id, left(trim(regexp_replace(display_name, '\s+', ' ', 'g')), 40) as name
  from public.social_accounts where platform = 'tiktok' and external_id is not null order by creator_id, created_at
)
select p.username, p.display_name, t.name as tiktok_name,
  coalesce(trim(p.display_name), '') = '' or lower(trim(p.display_name)) = lower(p.username) as would_rename, p.avatar_url is null as no_picture
from public.profiles p join first_tt t on t.creator_id = p.id
where not coalesce(p.hidden, false) and p.role <> 'admin' and p.username <> 'jonnypunan1'
  and (coalesce(trim(p.display_name), '') = '' or lower(trim(p.display_name)) = lower(p.username) or p.avatar_url is null);

-- 2. Then the change itself (remove the comment marks to run it)
-- with first_tt as (
--   select distinct on (creator_id) creator_id, left(trim(regexp_replace(display_name, '\s+', ' ', 'g')), 40) as name
--   from public.social_accounts where platform = 'tiktok' and external_id is not null order by creator_id, created_at
-- )
-- update public.profiles p set display_name = t.name from first_tt t
-- where t.creator_id = p.id and t.name <> '' and not coalesce(p.hidden, false) and p.role <> 'admin' and p.username <> 'jonnypunan1'
--   and (coalesce(trim(p.display_name), '') = '' or lower(trim(p.display_name)) = lower(p.username));
