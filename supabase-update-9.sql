-- Update 9: remembers who has already been sent a one-time announcement email, so nobody gets it twice.
-- Paste into Supabase > SQL Editor > Run. Safe to run twice.
-- No one on the site can read or change this table. Only the send-reminders function (which runs with the server key) can.

create table if not exists announcements_sent (
  tag      text not null,
  user_id  uuid not null references profiles(id) on delete cascade,
  sent_at  timestamptz not null default now(),
  primary key (tag, user_id)
);
alter table announcements_sent enable row level security;      -- on, with no policies: members and visitors are locked out
revoke all on announcements_sent from anon, authenticated;
