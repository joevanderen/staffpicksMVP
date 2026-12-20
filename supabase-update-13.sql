-- Update 13: "Tried it" follow-ups (from My list), and the groundwork for them.
-- Paste into Supabase > SQL Editor > Run. Safe to run twice. (@mentions and late answers need no database changes.)

-- A follow-up is a normal post that points at the post it is about.
alter table posts add column if not exists tried_post_id uuid references posts(id) on delete cascade;
create index if not exists posts_tried_idx on posts (tried_post_id) where tried_post_id is not null;

-- One daily answer per person per day, as before. Follow-ups don't count toward that.
drop index if exists posts_one_per_day;
create unique index posts_one_per_day on posts (day, device_id) where tried_post_id is null;
-- And one follow-up per person per original answer.
create unique index if not exists posts_one_tried on posts (user_id, tried_post_id) where tried_post_id is not null;

-- Members can no longer slip a follow-up in through the side door: only the function below makes them.
drop policy if exists "members add posts" on posts;
create policy "members add posts" on posts for insert to authenticated
  with check (is_member() and user_id = auth.uid() and device_id = 'u:' || auth.uid()::text and hidden = false and tried_post_id is null);

-- Post a follow-up about something on your list. Today only, at most one per answer.
create or replace function post_tried_it(p_post uuid, p_caption text, p_link text default null)
returns posts language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  o posts;
  me profiles;
  r posts;
begin
  select * into me from profiles where id = uid and not blocked;
  if not found then raise exception 'not_member'; end if;
  select * into o from posts where id = p_post and not hidden;
  if not found then raise exception 'not_found'; end if;
  if o.tried_post_id is not null then raise exception 'not_found'; end if;      -- no follow-ups of follow-ups
  if o.user_id = uid then raise exception 'own_post'; end if;
  if not exists (select 1 from saves where post_id = p_post and user_id = uid) then raise exception 'not_saved'; end if;
  p_caption := btrim(coalesce(p_caption, ''));
  p_link    := nullif(btrim(coalesce(p_link, '')), '');
  if char_length(p_caption) not between 1 and 300 then raise exception 'bad_caption'; end if;
  if p_link is not null and (char_length(p_link) > 500 or p_link !~* '^https?://') then raise exception 'bad_link'; end if;
  if exists (select 1 from posts where user_id = uid and tried_post_id = p_post) then raise exception 'already_tried'; end if;
  insert into posts (day, author_name, device_id, user_id, title, caption, link, scope, tried_post_id)
  values (ba_today(), me.display_name, 'u:' || uid, uid, left(o.title, 120), p_caption, p_link, 'global', p_post)
  returning * into r;
  return r;
end $$;
revoke all on function post_tried_it(uuid, text, text) from public, anon;
grant execute on function post_tried_it(uuid, text, text) to authenticated;

-- Editing your own follow-up reuses edit_my_post (same day only), so nothing more is needed there.
