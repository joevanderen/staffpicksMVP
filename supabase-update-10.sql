-- Update 10: a "Tell me what's broken or missing" box. Paste into Supabase > SQL Editor > Run. Safe to run twice.
-- Members can send a note and see their own notes. Admins can see everyone's and tick them off. Nobody else can read them.

create table if not exists feedback (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references profiles(id) on delete cascade,
  kind       text not null default 'idea' check (kind in ('bug', 'idea', 'other')),
  message    text not null check (char_length(message) between 1 and 1000),
  device     text,                                   -- e.g. a short browser/phone description, to help with bug hunting
  done       boolean not null default false,
  created_at timestamptz not null default now()
);
alter table feedback enable row level security;
drop policy if exists "read own or admin feedback" on feedback;
create policy "read own or admin feedback" on feedback for select to authenticated using (user_id = auth.uid() or is_admin());
drop policy if exists "admins update feedback" on feedback;
create policy "admins update feedback" on feedback for update to authenticated using (is_admin()) with check (is_admin());
grant select on feedback to authenticated;
grant update (done) on feedback to authenticated;       -- admins can tick things off; nobody can edit what was written

-- The only way to send one. Up to 5 an hour per person.
create or replace function send_feedback(p_kind text, p_message text, p_device text default null) returns void
language plpgsql security definer set search_path = public as $$
declare m text := btrim(coalesce(p_message, ''));
begin
  if not is_member() then raise exception 'Log in first.'; end if;
  if p_kind is null or p_kind not in ('bug', 'idea', 'other') then p_kind := 'other'; end if;
  if char_length(m) < 1 or char_length(m) > 1000 then raise exception 'bad_message'; end if;
  if (select count(*) from feedback where user_id = auth.uid() and created_at > now() - interval '1 hour') >= 5 then raise exception 'too_many'; end if;
  insert into feedback (user_id, kind, message, device)
  values (auth.uid(), p_kind, m, left(nullif(btrim(coalesce(p_device, '')), ''), 200));
end $$;
revoke execute on function send_feedback(text, text, text) from public, anon;
grant execute on function send_feedback(text, text, text) to authenticated;
