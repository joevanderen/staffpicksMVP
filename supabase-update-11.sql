-- Update 11: reply emails (comments on your answers) and Inbox skips that follow your account.
-- Paste into Supabase > SQL Editor > Run. Safe to run twice.

-- 1) Reply emails. Everyone is ON unless they switch it off. One small row per person records the choice
--    and when we last emailed them, so we never send more than we should. Only the email function writes last_sent_at.
create table if not exists reply_mail (
  user_id      uuid primary key references profiles(id) on delete cascade,
  off          boolean not null default false,
  last_sent_at timestamptz,
  updated_at   timestamptz not null default now()
);
alter table reply_mail enable row level security;
drop policy if exists "read own reply mail" on reply_mail;
create policy "read own reply mail" on reply_mail for select to authenticated using (user_id = auth.uid());
grant select on reply_mail to authenticated;

-- Today's members start from now: comments written before this update never trigger an email.
insert into reply_mail (user_id, last_sent_at) select id, now() from profiles on conflict (user_id) do nothing;

-- The only way to change your own choice.
create or replace function set_reply_emails(p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_member() then raise exception 'Log in first.'; end if;
  insert into reply_mail (user_id, off, last_sent_at) values (auth.uid(), not coalesce(p_on, true), now())
  on conflict (user_id) do update set off = not coalesce(p_on, true), updated_at = now();
end $$;
revoke execute on function set_reply_emails(boolean) from public, anon;
grant execute on function set_reply_emails(boolean) to authenticated;

-- 2) Days you chose to skip in the Inbox, saved to your account so they stay skipped on your phone and computer.
create table if not exists inbox_skips (
  user_id uuid not null references profiles(id) on delete cascade,
  day     date not null,
  primary key (user_id, day)
);
alter table inbox_skips enable row level security;
drop policy if exists "read own skips" on inbox_skips;
create policy "read own skips" on inbox_skips for select to authenticated using (user_id = auth.uid());
grant select on inbox_skips to authenticated;

create or replace function skip_days(p_days date[]) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_member() then raise exception 'Log in first.'; end if;
  if p_days is null or cardinality(p_days) = 0 then return; end if;
  if cardinality(p_days) > 120 then raise exception 'too_many'; end if;
  insert into inbox_skips (user_id, day) select auth.uid(), d from unnest(p_days) as d on conflict do nothing;
end $$;
revoke execute on function skip_days(date[]) from public, anon;
grant execute on function skip_days(date[]) to authenticated;
