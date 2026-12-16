-- Update 12: friends (requests, accepting, and a Friends tab). Paste into Supabase > SQL Editor > Run. Safe to run twice.
-- This step changes who you CAN be friends with, not who can see what: every answer is still visible to every member.

-- A friendship is one row, stored with the smaller id first, so there is never a duplicate or a mirror.
create table if not exists friendships (
  a          uuid not null references profiles(id) on delete cascade,
  b          uuid not null references profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (a, b),
  check (a < b)
);
create index if not exists friendships_b_idx on friendships (b);
alter table friendships enable row level security;
drop policy if exists "read own friendships" on friendships;
create policy "read own friendships" on friendships for select to authenticated using (a = auth.uid() or b = auth.uid());
grant select on friendships to authenticated;

-- A request waits until the other person accepts. A declined request stays on file (the sender just sees "Requested").
create table if not exists friend_requests (
  from_id    uuid not null references profiles(id) on delete cascade,
  to_id      uuid not null references profiles(id) on delete cascade,
  declined   boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (from_id, to_id),
  check (from_id <> to_id)
);
create index if not exists friend_requests_to_idx on friend_requests (to_id);
alter table friend_requests enable row level security;
drop policy if exists "read own requests" on friend_requests;
create policy "read own requests" on friend_requests for select to authenticated
  using (from_id = auth.uid() or (to_id = auth.uid() and not declined));
grant select on friend_requests to authenticated;

-- Make two people friends (internal helper; nobody can call it from the site).
create or replace function make_friends(x uuid, y uuid) returns void
language sql security definer set search_path = public as $$
  insert into friendships (a, b) select least(x, y), greatest(x, y) where x <> y
  on conflict do nothing;
  delete from friend_requests where (from_id = x and to_id = y) or (from_id = y and to_id = x);
$$;
revoke execute on function make_friends(uuid, uuid) from public, anon, authenticated;

-- Ask someone to be your friend. If they already asked you, you become friends right away.
-- Returns 'friends', 'pending' or 'already'. Up to 20 requests per person.
create or replace function send_friend_request(p_to uuid) returns text
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if not is_member() then raise exception 'Log in first.'; end if;
  if p_to is null or p_to = me then raise exception 'bad_person'; end if;
  if not exists (select 1 from profiles where id = p_to and not blocked) then raise exception 'bad_person'; end if;
  if exists (select 1 from friendships where a = least(me, p_to) and b = greatest(me, p_to)) then return 'already'; end if;
  if exists (select 1 from friend_requests where from_id = p_to and to_id = me) then
    perform make_friends(me, p_to);
    return 'friends';
  end if;
  if exists (select 1 from friend_requests where from_id = me and to_id = p_to) then return 'pending'; end if;
  if (select count(*) from friend_requests where from_id = me) >= 20 then raise exception 'too_many'; end if;
  insert into friend_requests (from_id, to_id) values (me, p_to);
  return 'pending';
end $$;
revoke execute on function send_friend_request(uuid) from public, anon;
grant execute on function send_friend_request(uuid) to authenticated;

-- Answer a request someone sent you. Declining is silent: they keep seeing "Requested".
create or replace function respond_friend_request(p_from uuid, p_accept boolean) returns void
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if not is_member() then raise exception 'Log in first.'; end if;
  if not exists (select 1 from friend_requests where from_id = p_from and to_id = me) then return; end if;
  if coalesce(p_accept, false) then perform make_friends(me, p_from);
  else update friend_requests set declined = true where from_id = p_from and to_id = me; end if;
end $$;
revoke execute on function respond_friend_request(uuid, boolean) from public, anon;
grant execute on function respond_friend_request(uuid, boolean) to authenticated;

-- Take back a request you sent.
create or replace function cancel_friend_request(p_to uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_member() then raise exception 'Log in first.'; end if;
  delete from friend_requests where from_id = auth.uid() and to_id = p_to;
end $$;
revoke execute on function cancel_friend_request(uuid) from public, anon;
grant execute on function cancel_friend_request(uuid) to authenticated;

-- End a friendship. The other person is not told.
create or replace function remove_friend(p_other uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_member() then raise exception 'Log in first.'; end if;
  delete from friendships where a = least(auth.uid(), p_other) and b = greatest(auth.uid(), p_other);
end $$;
revoke execute on function remove_friend(uuid) from public, anon;
grant execute on function remove_friend(uuid) to authenticated;

-- New members become friends with whoever invited them (same function as before, plus one line).
create or replace function redeem_invite(p_code text, p_username text, p_display_name text) returns profiles
  language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  uname text := lower(trim(p_username));
  dname text := trim(p_display_name);
  i invites;
  p profiles;
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  if exists (select 1 from profiles where id = uid) then raise exception 'already_member'; end if;
  if uname !~ '^[a-z0-9_]{3,20}$' then raise exception 'bad_username'; end if;
  if uname = any (array['admin','administrator','root','support','staff','mod','moderator','help','system',
                        'algorhythm','thealgorhythm','null','undefined','me','you','everyone','all']) then
    raise exception 'reserved_username';
  end if;
  if not (char_length(dname) between 1 and 40) then raise exception 'bad_name'; end if;
  if exists (select 1 from profiles where username = uname) then raise exception 'username_taken'; end if;
  update invites set uses_left = uses_left - 1
   where code = upper(trim(p_code)) and uses_left > 0 and (expires_at is null or expires_at > now())
   returning * into i;
  if not found then raise exception 'bad_invite'; end if;
  insert into profiles (id, username, display_name, role, invited_by, invite_code)
  values (uid, uname, dname, case when i.grants_admin then 'admin' else 'member' end, i.created_by, i.code)
  returning * into p;
  if i.created_by is not null then perform make_friends(uid, i.created_by); end if;
  return p;
end $$;

-- Starting point for today's members: everyone is friends with the first admin (you), and with whoever invited them.
insert into friendships (a, b)
select least(p.id, f.id), greatest(p.id, f.id)
from profiles p, (select id from profiles where role = 'admin' order by created_at limit 1) f
where p.id <> f.id and not p.blocked
on conflict do nothing;
insert into friendships (a, b)
select least(id, invited_by), greatest(id, invited_by) from profiles
where invited_by is not null and invited_by <> id
on conflict do nothing;
