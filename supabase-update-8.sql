-- Update 8: reminder emails (people choose Never / Daily / Weekly). Paste into Supabase > SQL Editor > Run. Safe to run twice.
-- Each person's choice lives in its own table that only they can read, so nobody else sees it (or their unsubscribe link).

create table if not exists reminder_prefs (
  user_id      uuid primary key references profiles(id) on delete cascade,
  pref         text not null default 'never' check (pref in ('never', 'daily', 'weekly')),
  hour         int  not null default 8 check (hour between 0 and 23),   -- the hour they want it, in their own time zone
  tz           text not null default 'America/Argentina/Buenos_Aires',
  unsub_token  uuid not null default gen_random_uuid(),
  last_sent_at timestamptz,
  updated_at   timestamptz not null default now()
);
alter table reminder_prefs enable row level security;
drop policy if exists "read own reminder prefs" on reminder_prefs;
create policy "read own reminder prefs" on reminder_prefs for select to authenticated using (user_id = auth.uid());
grant select on reminder_prefs to authenticated;

-- The only way to change your own choice.
create or replace function set_reminders(p_pref text, p_hour int, p_tz text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_member() then raise exception 'Log in first.'; end if;
  if p_pref not in ('never', 'daily', 'weekly') then raise exception 'bad_pref'; end if;
  if p_hour is null or p_hour not between 0 and 23 then raise exception 'bad_hour'; end if;
  if p_tz is null or char_length(p_tz) > 60 or p_tz !~ '^[A-Za-z0-9_/+-]+$' then p_tz := 'America/Argentina/Buenos_Aires'; end if;
  insert into reminder_prefs (user_id, pref, hour, tz) values (auth.uid(), p_pref, p_hour, p_tz)
  on conflict (user_id) do update set pref = excluded.pref, hour = excluded.hour, tz = excluded.tz, updated_at = now();
end $$;
revoke execute on function set_reminders(text, int, text) from public, anon;
grant execute on function set_reminders(text, int, text) to authenticated;
