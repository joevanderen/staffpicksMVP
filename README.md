# Staff Picks

A tiny static site: one question a day for everybody. No build step, no packages.

## Preview it on your computer
Unzip the folder, then double-click `index.html`. It starts in **demo mode**: everything stays in your browser, with sample friends and a week of past days so you can see the sidebar, inbox and feed filled in. The "Demo tools" box at the bottom lets you pretend you joined 6 days ago (to fill the inbox) and jump to tomorrow (to see the daily gate, late answers and the inbox grow).

## How a day works
- A day starts at **6:00 AM Buenos Aires time** (09:00 UTC).
- You must answer **today's** question before you can see anything else. Reveal it, answer it, and the feed, archive and inbox unlock.
- Days you skipped sit in your **Inbox** (the last 7 days only). Answer what you like, **Skip all** clears the rest, and skips are saved to your account. New people start with an empty inbox.
- **New members** can read the last 7 days of answers during their first 7 days (read-only, with "Answer this one too"). Older days stay locked until answered, and show how many people answered.
- **New answers** (used to be "Late to the Party") shows answers friends posted after you, on days you already answered.
- Each day's question is chosen once (equal chance for every prompt, no repeats until the list runs out, never the same category within 3 days, and categories that haven't come up for a while are favored) and then frozen, so editing the list never changes past days.

## The prompt list (master document)
`prompts.csv` holds every prompt: real ones, plus 40 fake ones that only appear in the reveal animation. Edit it in Google Sheets or Excel, then send it back to me and I'll regenerate `prompts.js` (the file the site actually reads). Columns:
- `weight`: 1 (common) to 10 (rare). `11` = fake, never chosen. Everything is 1 for now.
- `repeatable`: yes = may be asked again once the unused prompts run out.
- `status`: `ready` prompts can be chosen. Anything else (like "needs completion") is skipped.

## Put a real shared feed online (about 15 minutes)

### 1. The database (Supabase, free)
1. Make a project at supabase.com.
2. **SQL Editor > New query**, paste all of `supabase-setup.sql`, press **Run**. This version **erases** the old weekly-version test tables and creates the new ones.
3. Copy the **Project URL** and an API key (the legacy **anon** key starting with `eyJ`, or the newer **publishable** key starting with `sb_publishable_`).
4. Paste both into `config.js` (`SUPABASE_URL` and `SUPABASE_ANON_KEY`). The key is meant to be public.
5. Open `index.html` once, answer, and check that a row shows up in the `posts` table. The bottom bar should say "shared feed" instead of "DEMO MODE".

### 2. Host it on GitHub Pages
1. Create a public repo and upload every file in this folder.
2. **Settings > Pages**: Source = "Deploy from a branch", Branch = `main`, folder = `/ (root)`.
3. In a minute your site is at `https://YOUR-USERNAME.github.io/REPO-NAME/`.

### Removing a post or changing a day's question
Supabase dashboard > **Table Editor**, edit or delete the row in `posts` or `daily_prompts`.

## Links in answers
Pasting a link adds a smart button ("Listen on Spotify", "Watch on YouTube", "Open in Google Maps", and so on). Spotify and YouTube links also get a "Play here" button that loads a small embedded player.

## Honest limits of this beta
- Anyone with the site address can type any name. Fine for trusted friends. Add email login, an admin page and blocking before sharing widely.
- Someone who clears their browser data or switches devices counts as a new person (and gets an empty inbox).
- "My list" is saved on each device only.
- Fonts come from Google Fonts; offline, similar system fonts are used.

## Updating a live site (update 1)
1. In Supabase, run `supabase-update-1.sql` (it only adds things; nothing is deleted).
2. Then upload the new site files to GitHub, replacing the old ones (keep your config.js keys).

## Accounts (update 2)
Do these in order.

1. **Supabase, SQL Editor:** run `supabase-update-2.sql` (after update 1). The last result shows `your_admin_invite_code`. Copy it.
2. **Supabase, Authentication, URL Configuration:** set **Site URL** to your site address (for now your GitHub address, for example `https://joevanderen.github.io/YOUR-REPO/`). Under **Redirect URLs** add `https://joevanderen.github.io/**` and, once it works, `https://thealgorhythm.org/**`. The login email's link sends people back to these addresses, so this step matters.
3. (Later, optional) **Codes instead of links:** once you connect your own email sender in Supabase (Authentication, Emails, SMTP), you can edit the templates to include `{{ .Token }}`, then set `LOGIN_METHOD: "code"` in `config.js`. Until then, `"link"` (the default) works with Supabase's built-in email.
4. **GitHub:** upload ALL the files from this folder over the old ones. There is a new file, `auth.js`, so don't skip it.
5. **Open your site with your admin invite:** `https://YOUR-SITE/#invite=YOUR_CODE`. Enter your email, then the code from the email, then pick your name (like "Joe V.") and a username.
6. **Link old answers:** open `supabase-link-friends.sql`, run the first two queries, then run `select link_old_data('yourusername', 'TheNameYouTypedBefore');` for each person right after they join, before they answer anything new.
7. **Invite friends:** in the site, "Invite a friend" makes links (as admin you can make links that several people can use).
8. **When everyone has joined and been linked:** run `supabase-lock.sql` and set `REQUIRE_LOGIN: true` in `config.js`.

## Comments (update 3)
1. In Supabase's SQL Editor, run `supabase-update-3.sql`.
2. Upload all the files to GitHub over the old ones.
Comments are for logged-in members only, 200 characters, shown under each post.

## Card designer (update 4)
1. In Supabase's SQL Editor, run `supabase-update-4.sql`.
2. Upload all the files to GitHub over the old ones. There is a new file, `cardstyle.js`.
Members open "Design my card" in the sidebar. Their look applies to their new answers.

## Member questions, weekly vote and credit (update 5)
1. In Supabase's SQL Editor, run `supabase-update-5.sql`. (It's safe to run once; it only adds things.)
2. Upload all the files to GitHub over the old ones. Nothing new to add; `app.js`, `style.css` and `config.js` changed.
3. Members get a **Questions** item in the sidebar: this week's vote, a "Suggest a question" form and a list of their own suggestions. As admin you also see **Waiting for approval**.

How it works:
- Members suggest up to 3 questions in any 7 days (admins have no limit and skip approval). You approve each one and can fix the wording; to skip approval, set `question_approval` to `off` in the `app_settings` table.
- Approved questions wait in a pool nobody can see. Monday to Friday, once the pool holds 2 or more, 3 are drawn at random (fewer if the pool is small) and a vote opens for the coming Sunday.
- Everyone rates each candidate: +1 "Well, let me tell you!", 0 "I am indifferent to this question", -1 "I don't even want to answer this with my psychologist". You can't rate your own. Ratings are anonymous and totals stay hidden until voting closes at **Sunday 6:00 AM Buenos Aires**.
- At the close: the top score becomes Sunday's question (ties broken randomly). Others with a score above 0 join the daily rotation (3 times as likely as a normal prompt, change `QUESTION_BOOST` in `config.js`). A score of 0 goes back to the pool for one more draw, then retires. Below 0 with 3 or more raters retires it. Retired questions are never credited to anyone.
- No scheduled job is needed: the first visit after each moment does the draw or the close.
- Credit: a question that gets asked shows "Submitted by Name" (linked to their profile) on its day, and the profile shows "Questions asked". Who wrote a question stays hidden until then. The site can't show it to anyone, including you; only the Supabase dashboard (the `question_authors` table) can.
- Before you run the SQL, the site still works; the Questions page just stays empty.

## Profile photos and reaction faces (update 6)
1. In Supabase's SQL Editor, run `supabase-update-6.sql`. It makes a **private** photo bucket called `faces`, so only logged-in members can see photos.
2. Upload all the files to GitHub over the old ones. Until the SQL is run the site works as before and the photo pages stay out of the way.
3. Members get **My photos** in the sidebar: a main photo, plus three optional faces (surprised, happy, angry). Photos are squared and shrunk to 256 pixels in the browser before upload, which also removes any hidden location data. On a phone, "Take a photo" opens the front camera.
4. The main photo shows next to names on cards and comments and on profiles. When someone reacts to a post, their matching face appears on the card: surprised for "Woah, I've never heard of that!", happy for "Preach", angry for "No! God! No! God! Please! NO!". If they skipped a face, their main photo appears with a colored ring. If they have no photo, a colored circle with their initial.
5. Members can remove any or all of their photos. As admin you can remove someone's photos from their profile page. A blocked member's photos stop showing.

## Update 7: editing your answer, and sessions that time out gracefully

1. Run `supabase-update-7.sql` in the Supabase SQL Editor (safe to run twice). It adds `edited_at` to posts and an `edit_my_post` function that only lets you change your own answer while its day is still today (days turn over at 6 AM Buenos Aires).
2. Upload the site files over the old ones.

What changed:
- **Edit my answer**: a small link on your own card, today only. Edited answers show "· edited".
- **Timed-out logins**: the site now refreshes an expired login quietly and retries. If the login is really over (or you logged out in another tab), it shows the login screen with a note instead of failing with a database error. Whatever you were typing in the answer box is saved on the device and comes back after you log in.
- **First screen**: today's question appears on its own after a ~1 second shuffle (tap it to skip). Set `REVEAL: "instant"` in `config.js` to skip the shuffle entirely.
- **YouTube "Play here"**: the player now tells YouTube which site it is on, and if the video's owner has turned embedding off it says so and links to YouTube instead of showing a dead box.

## Update 8: reminder emails

People choose **Never / Every day / Once a week (Fridays)** on the new *Email reminders* page. Nobody gets email unless they pick it.
Each email has today's question, one or two answers from days the reader missed (no date, no question, so the days stay a mystery), the questions up for this week's vote, new comments on their answers, and a photo nudge if they have none.

Setup (once):
1. Run `supabase-update-8.sql` in the Supabase SQL Editor.
2. Supabase > Edge Functions > create a function named `send-reminders` and paste in `supabase/functions/send-reminders/index.ts`. Turn **off** "Verify JWT" for it (the function checks logins itself).
3. Supabase > Edge Functions > Secrets, add: `RESEND_API_KEY`, `MAIL_FROM` (for example `The Algorhythm <hello@thealgorhythm.org>`), `CRON_SECRET` (any long random string).
4. Run the schedule SQL below once (replace `YOUR_CRON_SECRET`). It calls the function every hour at 7 minutes past; the function only emails people whose chosen hour it is.

```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('algorhythm-reminders', '7 * * * *', $$
  select net.http_post(
    url := 'https://dzittshmfsrbopblfftc.supabase.co/functions/v1/send-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', 'YOUR_CRON_SECRET'),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000);   -- the default wait is a couple of seconds, too short once several emails go out
$$);
```
5. On the Email reminders page, pick a schedule and press **Send me one now** to check it works.

To stop all reminder emails: `select cron.unschedule('algorhythm-reminders');`

## Update 9: one-time announcement email

For telling everyone about new features (and nudging people to invite friends). The words live at the top of `supabase/functions/send-reminders/index.ts` in the `ANNOUNCE` block: the note from Joe, the "What's new" list and the invite paragraph. Each person's copy also shows a few answers they missed (no dates or questions), the week's answer count, today's question, and any new comments on their answers.

Setup (once): run `supabase-update-9.sql`, paste the updated function into Supabase and Deploy. Then, in the SQL Editor (use your `CRON_SECRET`; read the answer in `net._http_response` a few seconds later):

```sql
-- 1. PREVIEW: sends nothing, lists who would get it
select net.http_post(
  url := 'https://dzittshmfsrbopblfftc.supabase.co/functions/v1/send-reminders',
  headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', 'YOUR_CRON_SECRET'),
  body := '{"announce": true}'::jsonb, timeout_milliseconds := 60000);

-- 2. TEST: send it to just one person (change the username); not logged, can be repeated
--    body := '{"announce": true, "send": true, "only": "yourusername"}'

-- 3. SEND to everyone (each person at most once per tag)
--    body := '{"announce": true, "send": true}'

select id, status_code, content::text from net._http_response order by created desc limit 3;
```

Running step 3 twice is safe: people already logged in `announcements_sent` are skipped, and anyone whose send failed is retried. For a different announcement later, change the words and the `tag` in `ANNOUNCE`.

## Update 10: feedback box, and the Friday check-in

**Send feedback** (sidebar): members pick *Something's broken / I have an idea / Something else*, write up to 1000 characters, and send. Up to 5 an hour each. Members see only their own notes; admins see everyone's (with a short device description such as "iPhone/iPad Safari"), and can tick notes off with **Mark done**. Setup: run `supabase-update-10.sql` in the SQL Editor, then merge. You can also read the raw table in Supabase > Table Editor > `feedback`.

**Weekly check-in** (`queries/weekly-activity.sql`): paste query 1 into the SQL Editor for the trend (answers, people who answered, % of members active, busy days per week). The second query, inside the comment at the bottom, lists every member as active, slipping or quiet, which is the list of who to text. Nothing to install.

## Update 11a: welcome pass, invites, question picker
No SQL needed. Just merge. `prompts-draft.csv` holds 54 drafted questions with status `draft`, so nothing goes live. Change the ones you want to `ready`, move their rows into `prompts.csv`, and send it back to regenerate `prompts.js`.

## Update 11: reply emails, calmer Inbox
Three steps, in this order:
1. Run `supabase-update-11.sql` in the SQL Editor (creates `reply_mail` and `inbox_skips`; today's members start fresh, so old comments never trigger an email).
2. Deploy the new `supabase/functions/send-reminders/index.ts` (same function, Verify JWT still off). No new secrets. The hourly schedule you already have now also sends reply emails.
3. Merge the PR.

**Reply emails:** when friends comment on your answers, you get one small email. On by default; switch off on the Email reminders page, or with the one-click link in any email. Comments wait 10 minutes so a burst becomes one email; at most one email per person every 3 hours; nothing between 11 PM and 7 AM in the person's time (their reminder time zone, else Buenos Aires). Reactions only appear inside an email that already has a comment. Check it by looking at the hourly run's response in `net._http_response`: it now has a `replies` part with `due`, `sent` and `failed`.

**Inbox:** shows the last 7 days (older days stay in Past days), the badge stops at 9+, **Skip all** sits at the top, and skipped days follow your account to other devices. **New answers** is the new name for Late to the Party, with a line explaining what it is.

## Update 12: friends (step 1)
Order: 1) run `supabase-update-12.sql`, 2) deploy the new `supabase/functions/send-reminders/index.ts`, 3) merge.

- **Friends page** (sidebar): requests to answer, your friends, everyone else with an **Add friend** button. The same button is on every profile.
- Requests need accepting. Saying "Not now" is silent: the sender keeps seeing "Requested". Removing a friend or cancelling is silent too. Up to 20 requests per person.
- **Starting friendships:** the SQL makes everyone friends with the first admin (you) and with whoever invited them. New members become friends with their inviter automatically.
- **Friends tab:** each day's answers can be filtered to just your friends (and you). This does NOT hide anything yet: everyone still sees everything. Audiences come in the next step.
- Friend requests ride along in reply emails (they never trigger one by themselves).

## Update 13: "Tried it" follow-ups, late answers, @mentions
Order: 1) run `supabase-update-13.sql`, 2) deploy the new `supabase/functions/send-reminders/index.ts`, 3) merge.

- **"I did it" (My list):** on any saved item from someone else, **I did it** opens a short note box (300 characters, optional link). It posts to today's shelf in time order with a **Tried it** tag and a link back to the original answer. The original card shows "Bo tried this". It does **not** count as your daily answer, so it never uses up your day (and it doesn't unlock the shelf). One follow-up per saved item. Visible to every member for now.
- **The original author hears about it:** a "Friends who tried what you recommended" section on the Comments page (counts in the badge), plus a line in their reply email.
- **Late answers:** the shelf now reads oldest first. On days you already answered, anything posted after you sits under a **Posted after you** divider that shows the question again. The New answers page still lists them.
- **@mentions:** type `@` in a comment box for a pick-list of members (Tab/Enter picks the first). Mentions turn into profile links. The person mentioned sees the thread on their Comments page and gets it in their reply email.
- SQL: adds `posts.tried_post_id`, makes "one answer per day" apply to normal answers only, blocks follow-ups from being inserted directly (only `post_tried_it` can make them), and adds that function. Safe to run twice.

## Holiday email (Dec 24)
The words live in `ANNOUNCE` at the top of `supabase/functions/send-reminders/index.ts` (tag `holiday-2026-12`, so everyone gets it once, even though they got the December announcement). Steps: deploy the function, preview with `{"announce":true}`, send yourself a test with `{"announce":true,"send":true,"only":"yourusername"}`, then send to everyone with `{"announce":true,"send":true}`.
