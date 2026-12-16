-- The Friday check-in. Paste ONE of these into Supabase > SQL Editor and run it (the editor shows only the last result).
-- Answers from paused members and hidden answers are left out. "Day" here means a site day: it starts at 6 AM Buenos Aires. Weeks run Monday to Sunday. Hidden answers don't count.

-- ============ 1. THE TREND: is it becoming a habit? ============
-- people_active_pct is the number to watch: the share of members who answered at least once that week.
-- busy_days = days that week with 5 or more answers (the reveal is more fun when enough people have answered).
-- The last row is the current week, so it is still filling up.
with today as (select (now() at time zone 'utc' - interval '9 hours')::date as d),
weeks as (
  select generate_series(date_trunc('week', (select d from today) - 49)::date, date_trunc('week', (select d from today))::date, interval '7 days')::date as wk
),
p as (select po.user_id, po.day::date as d from posts po join profiles pr on pr.id = po.user_id where po.hidden = false and not pr.blocked),
daily as (select d, count(*) as n from p group by d),
agg as (
  select w.wk,
    (select count(*) from p where p.d >= w.wk and p.d < w.wk + 7) as answers,
    (select count(distinct user_id) from p where p.d >= w.wk and p.d < w.wk + 7) as people,
    (select count(*) from profiles m where not m.blocked and m.created_at < (w.wk + 7)::timestamp) as members,
    (select count(*) from daily where daily.d >= w.wk and daily.d < w.wk + 7 and daily.n >= 5) as busy_days
  from weeks w
)
select to_char(wk, 'Mon DD') as week_starting, answers, people as people_who_answered, members,
       round(100.0 * people / nullif(members, 0)) as people_active_pct, busy_days
from agg order by wk;

-- ============ 2. THE BOARD: who is active, slipping or quiet? (run separately) ============
-- Use it to decide who to text. "days_since" counts site days since their last answer.
/*
with today as (select (now() at time zone 'utc' - interval '9 hours')::date as d),
lastp as (select user_id, max(day::date) as last_day, count(*) as total from posts where hidden = false group by user_id)
select p.display_name, p.created_at::date as joined, coalesce(l.total, 0) as answers_total, l.last_day as last_answered,
       (select d from today) - l.last_day as days_since,
       case when l.last_day is null then 'never answered'
            when (select d from today) - l.last_day <= 7 then 'active (last 7 days)'
            when (select d from today) - l.last_day <= 14 then 'slipping (8-14 days)'
            else 'quiet (15+ days)' end as status
from profiles p left join lastp l on l.user_id = p.id
where not p.blocked
order by days_since asc nulls last, p.display_name;
*/
