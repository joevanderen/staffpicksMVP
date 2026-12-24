// The Algorhythm: reminder emails.
//
// Runs inside Supabase (an Edge Function). Once an hour a schedule calls it; it looks at who asked for a reminder
// at this hour, builds each person's email from the live data, and sends it through Resend.
//
// It also answers two small requests from the site:
//   POST  (logged-in member, {test:true})  -> sends that member one email right now
//   GET   ?unsub=<token>                   -> the one-click unsubscribe link in every email
//   GET   ?unsub_replies=<id>.<signature>  -> the one-click "stop reply emails" link
// Every hourly run also sends REPLY EMAILS: when friends comment on your answers you get one small batched email
// (reactions only ride along). On by default; at most one every 3 hours per person; never between 11 PM and 7 AM their time.
// And one thing only the site owner can ask for (needs the CRON_SECRET):
//   POST  {announce:true}                  -> a PREVIEW of who would get the one-time announcement (sends nothing)
//   POST  {announce:true, send:true}       -> sends it, once per person (logged in the announcements_sent table)
//   POST  {announce:true, send:true, only:"username"} -> sends it to just that one person (a test; not logged)
//
// Secrets it needs (Supabase > Edge Functions > Secrets):
//   RESEND_API_KEY, MAIL_FROM (e.g. The Algorhythm <hello@thealgorhythm.org>), CRON_SECRET (any long random string),
//   SITE_URL (optional, defaults to https://thealgorhythm.org), REPLY_TO (optional: where replies go).  SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided.

const env = (k, d = "") => Deno.env.get(k) || d;
const SB = env("SUPABASE_URL").replace(/\/$/, "");
const KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const SITE = env("SITE_URL", "https://thealgorhythm.org").replace(/\/$/, "");
const FROM = env("MAIL_FROM");
const RESEND = env("RESEND_API_KEY");
const CRON = env("CRON_SECRET");
const DAY_START_UTC_HOUR = 9;          // a day starts at 6 AM Buenos Aires = 09:00 UTC
const WEEKLY_DAY = "Fri";              // weekly emails go out on Fridays so there is still time to vote
const SITE_NAME = "The Algorhythm";
const FALLBACK_TZ = "America/Argentina/Buenos_Aires";
const REPLY_TO = env("REPLY_TO");      // optional: replies to the emails go here (for example your own address)

// ---------- the one-time announcement: edit the words here, then deploy ----------
const ANNOUNCE = {
  tag: "holiday-2026-12",              // each person gets each tag once. Use a new tag for a different announcement.
  subject: "Happy holidays from The Algorhythm (and a small favor)",
  note: [
    "Happy Christmas, Harry!",
    "Happy Christmas, Ron!",
    "Happy Holidays to all of you users of The Algorhythm! We have been having a lot of fun with the website the last couple of months and it would not have been possible without you! We hope you keep giving great answers to the daily question and maybe invite a few friends!",
    "Here is what is new since I last wrote to you all. We hope to keep fresh, fun things coming your way in 2027!"
  ],
  news: [
    ["Friends, and the Everyone / Friends switch", "Add friends, then use the tabs at the top of any day\u2019s shelf. Everyone shows every answer, just like always. Friends shows only your friends\u2019 answers. More ways to filter are coming. Anyone you invite is your friend automatically."],
    ["Replies by email", "When someone comments on your answer, mentions you, or tries something you recommended, you get one email. You can switch it off any time under Email reminders."],
    ["@mentions", "Type @ in a comment and pick a friend to call them in."],
    ["I did it", "Save something to My list, try it, then post a short follow-up. It lands on the shelf as a purple \u201cTried it\u201d card and gives the person who recommended it the credit."],
    ["Late answers", "Answers posted after yours appear under a \u201cPosted after you\u201d line, with the question shown again."],
    ["A calmer Inbox", "Your Inbox covers the last 7 days, and Skip all clears it in one tap."]
  ],
  invite: "Give the gift of The Algorhythm: invite a friend or two this week. It is free and takes a few seconds. Open Invite a friend, make a link, and send it however you like. Every new person is another voice in every day's answers, and you will be friends with anyone you invite."
};

// ---------- small helpers ----------
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const oneLine = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
const clip = (s, n) => { s = oneLine(s); return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dayKeyOf = (ms) => new Date(ms - DAY_START_UTC_HOUR * 3600e3).toISOString().slice(0, 10);
const addDays = (key, n) => new Date(Date.parse(key + "T00:00:00Z") + n * 86400e3).toISOString().slice(0, 10);
const plural = (n, one, many) => n + " " + (n === 1 ? one : many);

function localParts(now, tz) {
  const make = (zone) => new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23", weekday: "short" });
  let f;
  try { f = make(tz); } catch { try { f = make(FALLBACK_TZ); } catch { f = make("UTC"); } }
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { hour: parseInt(p.hour, 10) % 24, weekday: p.weekday };
}

// Is this person's email due right now?
function due(pref, now) {
  if (!pref || pref.pref === "never") return false;
  const lp = localParts(now, pref.tz);
  if (lp.hour !== pref.hour) return false;
  const last = pref.last_sent_at ? Date.parse(pref.last_sent_at) : 0;
  if (pref.pref === "daily") return now.getTime() - last > 20 * 3600e3;
  if (pref.pref === "weekly") return lp.weekday === WEEKLY_DAY && now.getTime() - last > 6 * 86400e3;
  return false;
}

// ---------- talking to Supabase ----------
async function rest(path) {
  const r = await fetch(SB + "/rest/v1" + path, { headers: { apikey: KEY, Authorization: "Bearer " + KEY } });
  if (!r.ok) throw new Error("Supabase " + path.split("?")[0] + ": " + (await r.text()).slice(0, 200));
  return r.json();
}
async function restPatch(path, body) {
  const r = await fetch(SB + "/rest/v1" + path, {
    method: "PATCH", headers: { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error("Supabase update: " + (await r.text()).slice(0, 200));
}
async function restPost(path, body) {
  const r = await fetch(SB + "/rest/v1" + path, {
    method: "POST", headers: { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error("Supabase save: " + (await r.text()).slice(0, 200));
}
async function restUpsert(path, body) {
  const r = await fetch(SB + "/rest/v1" + path, {
    method: "POST", headers: { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error("Supabase save: " + (await r.text()).slice(0, 200));
}
// A signed, per-person token for the "stop reply emails" link (no table needed; only this function can make one).
async function sign(userId) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("replies:" + CRON), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(userId)));
  return Array.from(sig.slice(0, 16)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function emailsById() {
  const out = {};
  for (let page = 1; page <= 20; page++) {
    const r = await fetch(SB + "/auth/v1/admin/users?page=" + page + "&per_page=200", { headers: { apikey: KEY, Authorization: "Bearer " + KEY } });
    if (!r.ok) throw new Error("Supabase users: " + (await r.text()).slice(0, 200));
    const j = await r.json();
    const list = j.users || [];
    for (const u of list) if (u.email) out[u.id] = u.email;
    if (list.length < 200) break;
  }
  return out;
}

// Everything the emails are made from, loaded once per run.
async function loadContext(now) {
  const today = dayKeyOf(now.getTime());
  const since = addDays(today, -8);
  const sinceIso = new Date(now.getTime() - 9 * 86400e3).toISOString();
  const [profiles, posts, reactions, comments, prompts, questions, votes] = await Promise.all([
    rest("/profiles?select=id,username,display_name,blocked,photos,created_at&limit=2000"),
    rest("/posts?select=id,day,user_id,author_name,title,caption,created_at&hidden=eq.false&day=gte." + since + "&limit=3000"),
    rest("/reactions?select=post_id&created_at=gte." + sinceIso + "&limit=20000"),
    rest("/comments?select=post_id,user_id,author_name,created_at&hidden=eq.false&created_at=gte." + sinceIso + "&limit=10000"),
    rest("/daily_prompts?select=day,prompt&day=eq." + today),
    rest("/questions?select=id,text,round_day&status=eq.candidate&limit=50").catch(() => []),
    rest("/question_votes?select=question_id,user_id&limit=5000").catch(() => [])
  ]);
  const ctx = { now, today, profiles: {}, posts, comments, question: (prompts[0] && prompts[0].prompt) || "", candidates: [], votesBy: {}, score: {} };
  for (const p of profiles) ctx.profiles[p.id] = p;
  for (const r of reactions) ctx.score[r.post_id] = (ctx.score[r.post_id] || 0) + 1;
  for (const c of comments) ctx.score[c.post_id] = (ctx.score[c.post_id] || 0) + 2;
  ctx.reactionCount = {}; ctx.commentCount = {};
  for (const r of reactions) ctx.reactionCount[r.post_id] = (ctx.reactionCount[r.post_id] || 0) + 1;
  for (const c of comments) ctx.commentCount[c.post_id] = (ctx.commentCount[c.post_id] || 0) + 1;
  ctx.candidates = (questions || []).filter((q) => q.round_day && q.round_day > today);
  const open = new Set(ctx.candidates.map((q) => q.id));
  for (const v of votes || []) if (open.has(v.question_id)) (ctx.votesBy[v.user_id] = ctx.votesBy[v.user_id] || new Set()).add(v.question_id);
  ctx.answeredToday = posts.filter((p) => p.day === today).length;
  return ctx;
}

// ---------- what goes in one person's email ----------
function contentFor(userId, ctx, pref, opts = {}) {
  const me = ctx.profiles[userId] || {};
  const today = ctx.today;
  const myDays = new Set(ctx.posts.filter((p) => p.user_id === userId).map((p) => p.day));
  const joined = me.created_at ? dayKeyOf(Date.parse(me.created_at)) : addDays(today, -7);
  const answeredToday = myDays.has(today);

  // days they missed in the last week (never today; today's answers stay hidden until they answer)
  const missedDays = [];
  for (let i = 1; i <= 7; i++) { const d = addDays(today, -i); if (d >= joined && !myDays.has(d)) missedDays.push(d); }

  // one or two answers from those days, the most talked-about first, at most one per day. No date, no question: a little mystery.
  const missedSet = new Set(missedDays);
  const best = {};
  for (const p of ctx.posts) {
    if (!missedSet.has(p.day) || p.user_id === userId) continue;
    const author = ctx.profiles[p.user_id];
    if (!author || author.blocked) continue;
    const s = ctx.score[p.id] || 0;
    if (!best[p.day] || s > best[p.day].s || (s === best[p.day].s && p.created_at < best[p.day].p.created_at)) best[p.day] = { s, p };
  }
  const picks = Object.values(best).sort((a, b) => b.s - a.s || (a.p.created_at < b.p.created_at ? 1 : -1)).slice(0, opts.maxPicks || 2).map((x) => x.p);

  // anonymous vote: only if there is something this person hasn't rated yet
  const voted = ctx.votesBy[userId] || new Set();
  const toVote = ctx.candidates.filter((q) => !voted.has(q.id));

  // comments from others on their answers since the last email (or the last week)
  const mine = {}; for (const p of ctx.posts) if (p.user_id === userId) mine[p.id] = p;
  const cutoff = Math.max(pref && pref.last_sent_at ? Date.parse(pref.last_sent_at) : 0, ctx.now.getTime() - 7 * 86400e3);
  const newComments = ctx.comments.filter((c) => mine[c.post_id] && c.user_id !== userId && Date.parse(c.created_at) > cutoff);
  const commenters = [...new Set(newComments.map((c) => c.author_name).filter(Boolean))];
  const commentedPosts = [...new Set(newComments.map((c) => c.post_id))];

  const needsPhoto = !!(me.photos !== undefined && !(me.photos && me.photos.main));
  const othersToday = ctx.answeredToday - (answeredToday ? 1 : 0);
  const weekStart = addDays(today, -6);
  const weekPosts = ctx.posts.filter((p) => p.day >= weekStart && ctx.profiles[p.user_id] && !ctx.profiles[p.user_id].blocked);
  return {
    name: me.display_name || "", weekAnswers: weekPosts.length, weekPeople: new Set(weekPosts.map((p) => p.user_id)).size,
    today, question: ctx.question, answeredToday, othersToday, missedCount: missedDays.length, picks: picks.map((p) => ({
      title: p.title, caption: p.caption, author: p.author_name, reactions: ctx.reactionCount[p.id] || 0, comments: ctx.commentCount[p.id] || 0
    })),
    toVote: toVote.map((q) => q.text), commenters, commentedPosts: commentedPosts.length,
    commentedTitle: commentedPosts.length === 1 ? mine[commentedPosts[0]].title : "", needsPhoto
  };
}

// ---------- the email itself ----------
const S = {
  body: "margin:0;padding:0;background:#2b7f86;",
  win: "background:#c0c0c0;border:2px solid #404040;border-top-color:#ffffff;border-left-color:#ffffff;",
  tb: "background:#000080;color:#ffffff;font:bold 14px Arial,Helvetica,sans-serif;padding:5px 9px;",
  brand: "background:#fde98a;border:1px solid #b9a24a;padding:8px 12px;font:30px Georgia,serif;color:#c0392b;",
  lab: "font:11px 'Courier New',monospace;text-transform:uppercase;letter-spacing:1.5px;color:#444444;padding:18px 2px 5px;",
  q: "background:#fffbe0;border:2px solid #b9a24a;padding:12px 14px;font:20px/1.35 'Courier New',monospace;color:#111111;",
  btn: "display:inline-block;background:#c0c0c0;border:2px solid #404040;border-top-color:#ffffff;border-left-color:#ffffff;color:#000000;text-decoration:none;font:bold 15px Arial,Helvetica,sans-serif;padding:8px 16px;",
  go: "display:inline-block;background:#f5c518;border:2px solid #404040;border-top-color:#ffffff;border-left-color:#ffffff;color:#000000;text-decoration:none;font:bold 15px Arial,Helvetica,sans-serif;padding:8px 16px;",
  card: "background:#fff8dc;border:1px solid #b9a24a;padding:12px 14px;",
  ttl: "font:bold 22px Georgia,serif;margin:0 0 4px;color:#111111;",
  cap: "font:14px/1.4 Arial,Helvetica,sans-serif;margin:0 0 6px;color:#111111;",
  meta: "font:12px Arial,Helvetica,sans-serif;color:#555555;",
  vote: "background:#ffffff;border:1px solid #888888;padding:8px 10px;font:15px 'Courier New',monospace;color:#111111;",
  hint: "font:12px Arial,Helvetica,sans-serif;color:#333333;padding:6px 2px 0;",
  note: "background:#fffbe0;border:1px solid #c9b84a;padding:8px 10px;font:13px Arial,Helvetica,sans-serif;color:#111111;",
  letter: "background:#fffbe0;border:1px solid #c9b84a;padding:14px 16px;font:15px/1.5 Arial,Helvetica,sans-serif;color:#111111;",
  item: "background:#ffffff;border:1px solid #888888;padding:8px 10px;font:14px/1.45 Arial,Helvetica,sans-serif;color:#111111;",
  foot: "font:12px/1.6 Arial,Helvetica,sans-serif;color:#e8f6f7;text-align:center;padding:14px 0 4px;"
};
const gap = '<div style="height:10px;line-height:10px;">&nbsp;</div>';

function pickCards(picks) {
  const html = [], text = [];
  picks.forEach((p, i) => {
    if (i) html.push(gap);
    const cap = clip(p.caption, 150);
    const m = ["— " + p.author, p.reactions ? plural(p.reactions, "reaction", "reactions") : "", p.comments ? plural(p.comments, "comment", "comments") : ""].filter(Boolean).join(" · ");
    html.push('<div style="' + S.card + '"><div style="' + S.ttl + '">' + esc(clip(p.title, 90)) + "</div>" +
      (cap ? '<div style="' + S.cap + '">' + esc(cap) + "</div>" : "") + '<div style="' + S.meta + '">' + esc(m) + "</div></div>");
    text.push(clip(p.title, 90) + (cap ? " - " + cap : "") + " (" + m + ")");
  });
  return { html: html.join(""), text };
}

// the little "for you" notes: new comments on your answers, add a photo
function notesFor(c, links) {
  const site = links.site.replace(/\/$/, ""), notes = [];
  if (c.commenters.length) {
    const names = c.commenters.length <= 2 ? c.commenters.join(" and ") : c.commenters.slice(0, 2).join(", ") + " and " + (c.commenters.length - 2) + " more";
    const on = c.commentedTitle ? 'your answer "' + clip(c.commentedTitle, 60) + '"' : plural(c.commentedPosts, "of your answers", "of your answers");
    notes.push({ html: "<b>" + esc(names) + "</b> commented on " + esc(on) + ". &nbsp;<a href=\"" + esc(site + "/#comments") + "\">Read them</a>", text: names + " commented on " + on + ": " + site + "/#comments" });
  }
  if (c.needsPhoto) notes.push({ html: "Add a photo so friends know who you are. &nbsp;<a href=\"" + esc(site + "/#photos") + "\">Add one</a>", text: "Add a photo so friends know who you are: " + site + "/#photos" });
  return notes;
}

function wrapEmail(parts, dateLabel, footHtml) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(SITE_NAME) + '</title></head>' +
    '<body style="' + S.body + '"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#2b7f86;"><tr><td align="center" style="padding:18px 10px;">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;' + S.win + '"><tr><td style="' + S.tb + '">' + esc(SITE_NAME) + '</td></tr>' +
    '<tr><td style="padding:14px;"><div style="' + S.brand + '">' + esc(SITE_NAME) + ' <span style="float:right;font:12px \'Courier New\',monospace;color:#222222;padding-top:12px;">' + esc(dateLabel) + "</span></div>" +
    parts.join("") + "</td></tr></table>" +
    '<div style="' + S.foot + 'max-width:600px;">' + footHtml + "</div>" +
    "</td></tr></table></body></html>";
}

function render(c, who, links, prefLabel) {
  const dateLabel = new Date(Date.parse(c.today + "T12:00:00Z")).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  const parts = [];
  const text = [];

  parts.push('<div style="' + S.lab + '">' + (c.question ? "Today's question" : "Today") + "</div>");
  if (c.question) {
    parts.push('<div style="' + S.q + '">' + esc(c.question) + "</div>");
    text.push("TODAY'S QUESTION", c.question, "");
  } else {
    parts.push('<div style="' + S.q + '">A new question is waiting for you.</div>');
    text.push("A new question is waiting for you.", "");
  }
  if (!c.answeredToday) {
    parts.push('<div style="padding-top:10px;"><a href="' + esc(links.site) + '" style="' + S.go + '">Answer it &rarr;</a></div>');
    text.push("Answer it: " + links.site, "");
  }
  if (c.othersToday > 0) {
    const t = plural(c.othersToday, "friend has", "friends have") + " answered so far today.";
    parts.push('<div style="' + S.hint + '">' + esc(t) + "</div>"); text.push(t, "");
  }

  if (c.picks.length) {
    parts.push('<div style="' + S.lab + '">While you were away</div>');
    text.push("WHILE YOU WERE AWAY");
    const pc = pickCards(c.picks); parts.push(pc.html); text.push(...pc.text);
    parts.push('<div style="padding-top:10px;"><a href="' + esc(links.site) + '" style="' + S.btn + '">Catch up on ' + esc(plural(c.missedCount, "missed day", "missed days")) + "</a></div>");
    parts.push('<div style="' + S.hint + '">Answer today\'s question, then open each day to see everyone\'s replies. The questions are a surprise.</div>');
    text.push("", "Catch up on " + plural(c.missedCount, "missed day", "missed days") + ": " + links.site, "");
  } else if (c.missedCount > 0) {
    parts.push('<div style="padding-top:12px;"><a href="' + esc(links.site) + '" style="' + S.btn + '">' + esc(plural(c.missedCount, "missed day", "missed days")) + " waiting for you</a></div>");
    text.push(plural(c.missedCount, "missed day", "missed days") + " waiting for you: " + links.site, "");
  }

  if (c.toVote.length) {
    parts.push('<div style="' + S.lab + '">Up for a vote &middot; closes Saturday night</div>');
    text.push("UP FOR A VOTE (closes Saturday night)");
    c.toVote.forEach((q, i) => { if (i) parts.push('<div style="height:6px;line-height:6px;">&nbsp;</div>'); parts.push('<div style="' + S.vote + '">' + esc((i + 1) + ". " + q) + "</div>"); text.push((i + 1) + ". " + q); });
    parts.push('<div style="' + S.hint + '">Votes are anonymous. The winner becomes Sunday\'s question.</div>');
    parts.push('<div style="padding-top:10px;"><a href="' + esc(links.vote) + '" style="' + S.btn + '">Cast your votes</a></div>');
    text.push("Votes are anonymous. Vote: " + links.vote, "");
  }

  const notes = notesFor(c, links);
  if (notes.length) {
    parts.push('<div style="' + S.lab + '">For you</div>');
    text.push("FOR YOU");
    notes.forEach((n, i) => { if (i) parts.push('<div style="height:6px;line-height:6px;">&nbsp;</div>'); parts.push('<div style="' + S.note + '">' + n.html + "</div>"); text.push(n.text); });
    text.push("");
  }

  const html = wrapEmail(parts, dateLabel, "You asked for " + esc(prefLabel) + ' reminders.<br><a href="' + esc(links.manage) + '" style="color:#ffffff;">Change how often</a> &middot; <a href="' + esc(links.unsub) + '" style="color:#ffffff;">Unsubscribe in one click</a>');
  const plain = SITE_NAME + " - " + dateLabel + "\n\n" + text.join("\n").trim() + "\n\n--\nChange how often: " + links.manage + "\nUnsubscribe: " + links.unsub + "\n";
  const subject = oneLine(c.question || "A new question is waiting on " + SITE_NAME).slice(0, 150);
  return { subject, html, text: plain };
}

function buildEmail(userId, ctx, pref, opts = {}) {
  const c = contentFor(userId, ctx, pref);
  // Don't nag someone who has already answered today and has nothing new to see (unless they asked for a test).
  if (!opts.force && pref.pref === "daily" && c.answeredToday && !c.commenters.length && !c.toVote.length) return null;
  const links = {
    site: SITE + "/", vote: SITE + "/#questions", manage: SITE + "/#reminders",
    unsub: SB + "/functions/v1/send-reminders?unsub=" + pref.unsub_token
  };
  const out = render(c, null, links, pref.pref === "weekly" ? "weekly" : "daily");
  if (pref.pref === "weekly") out.subject = c.picks.length || c.toVote.length ? "What you missed this week on " + SITE_NAME : (c.question ? c.question : out.subject);
  return { ...out, links };
}

// ---------- the one-time announcement ----------
function renderAnnounce(c, links) {
  const dateLabel = new Date(Date.parse(c.today + "T12:00:00Z")).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  const first = oneLine(c.name).split(" ")[0];
  const hello = first ? "Hey " + first + "," : "Hey,";
  const parts = [], text = [];
  const small = '<div style="height:6px;line-height:6px;">&nbsp;</div>';
  const btn = (href, label, st) => '<div style="padding-top:10px;"><a href="' + esc(href) + '" style="' + (st || S.btn) + '">' + label + "</a></div>";

  parts.push('<div style="padding-top:12px;"><img src="' + esc(SITE + "/holiday-2026.gif") + '" width="572" alt="Happy Holidays from The Algorhythm" style="display:block;width:100%;max-width:572px;height:auto;border:0;"></div>');
  parts.push('<div style="' + S.lab + '">A word from our founder</div>');
  parts.push('<div style="' + S.letter + '"><p style="margin:0 0 10px;">' + esc(hello) + "</p>" +
    ANNOUNCE.note.map((t) => '<p style="margin:0 0 10px;">' + esc(t) + "</p>").join("") + '<p style="margin:0;">Joe</p></div>');
  text.push("A WORD FROM OUR FOUNDER", hello, "", ...ANNOUNCE.note.flatMap((t) => [t, ""]), "Joe", "");

  parts.push('<div style="' + S.lab + '">What&#39;s new</div>');
  text.push("WHAT'S NEW");
  ANNOUNCE.news.forEach(([t, d], i) => {
    if (i) parts.push(small);
    parts.push('<div style="' + S.item + '"><b>' + esc(t) + "</b><br>" + esc(d) + "</div>");
    text.push("- " + t + ": " + d);
  });
  parts.push(btn(links.reminders, "Set up email reminders"));
  text.push("", "Set up email reminders: " + links.reminders, "");

  if (c.picks.length || c.weekAnswers > 0) {
    parts.push('<div style="' + S.lab + '">Lately on the site</div>');
    text.push("LATELY ON THE SITE");
    if (c.weekAnswers > 0) {
      const t = plural(c.weekAnswers, "answer", "answers") + " from " + plural(c.weekPeople, "friend", "friends") + " in the last week.";
      parts.push('<div style="' + S.hint + 'padding-bottom:8px;">' + esc(t) + "</div>"); text.push(t);
    }
    if (c.picks.length) {
      const pc = pickCards(c.picks); parts.push(pc.html); text.push(...pc.text);
      if (c.missedCount > 0) { parts.push(btn(links.site, "Catch up on " + esc(plural(c.missedCount, "missed day", "missed days")))); text.push("", "Catch up on " + plural(c.missedCount, "missed day", "missed days") + ": " + links.site); }
      parts.push('<div style="' + S.hint + '">Answer today\'s question, then open each day to see everyone\'s replies. The questions are a surprise.</div>');
    }
    text.push("");
  }

  if (c.question) {
    parts.push('<div style="' + S.lab + '">Today\'s question</div><div style="' + S.q + '">' + esc(c.question) + "</div>");
    text.push("TODAY'S QUESTION", c.question);
    if (!c.answeredToday) { parts.push(btn(links.site, "Answer it &rarr;", S.go)); text.push("Answer it: " + links.site); }
    text.push("");
  }

  const notes = notesFor(c, links);
  if (notes.length) {
    parts.push('<div style="' + S.lab + '">For you</div>'); text.push("FOR YOU");
    notes.forEach((n, i) => { if (i) parts.push(small); parts.push('<div style="' + S.note + '">' + n.html + "</div>"); text.push(n.text); });
    text.push("");
  }

  parts.push('<div style="' + S.lab + '">Bring a friend</div><div style="' + S.note + '">' + esc(ANNOUNCE.invite) + "</div>");
  parts.push(btn(links.invites, "Invite a friend &rarr;", S.go));
  text.push("BRING A FRIEND", ANNOUNCE.invite, "Invite a friend: " + links.invites, "");

  const html = wrapEmail(parts, dateLabel, 'A one-time note from Joe. Daily and weekly reminders are off unless you turn them on, and you can switch off reply emails in the same place.<br><a href="' + esc(links.manage) + '" style="color:#ffffff;">Email reminder settings</a>');
  const plain = SITE_NAME + " - " + dateLabel + "\n\n" + text.join("\n").trim() + "\n\n--\nA one-time note from Joe. Daily and weekly reminders are off unless you turn them on, and you can switch off reply emails in the same place.\nEmail reminder settings: " + links.manage + "\n";
  return { subject: ANNOUNCE.subject, html: christmas(html), text: plain };
}

// Bright red and green for the holiday email (swaps the usual colours in the finished HTML).
const CHRISTMAS = [
  ["#2b7f86", "#d4202c"], ["#000080", "#0f8a3c"], ["#c0c0c0", "#fdfbf3"], ["#fde98a", "#ffffff"], ["#c0392b", "#d4202c"],
  ["#b9a24a", "#0f8a3c"], ["#c9b84a", "#0f8a3c"], ["#fffbe0", "#fff6f6"], ["#fff8dc", "#f4fbf4"], ["#888888", "#0f8a3c"],
  ["#444444", "#0b6b2e"], ["#404040", "#0b6b2e"], ["#f5c518", "#d4202c"], ["#e8f6f7", "#ffffff"], ["color:#000000", "color:#ffffff"]
];
function christmas(html) {
  let h = html;
  for (const [from, to] of CHRISTMAS) h = h.split(from).join(to);
  // plain gray buttons turn green; the main button above turns red
  return h.split("background:#fdfbf3;border:2px solid #0b6b2e;border-top-color:#ffffff;border-left-color:#ffffff;color:#ffffff").join("background:#0f8a3c;border:2px solid #0b6b2e;border-top-color:#ffffff;border-left-color:#ffffff;color:#ffffff");
}

function buildAnnounce(userId, ctx) {
  const c = contentFor(userId, ctx, null, { maxPicks: 3 });
  const links = { site: SITE + "/", invites: SITE + "/#invites", reminders: SITE + "/#reminders", manage: SITE + "/#reminders" };
  return { ...renderAnnounce(c, links), links };
}

// ---------- sending ----------
async function sendMail(to, mail) {
  if (!RESEND || !FROM) throw new Error("RESEND_API_KEY and MAIL_FROM are not set.");
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: "Bearer " + RESEND, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM, to: [to], subject: mail.subject, html: mail.html, text: mail.text,
      ...(REPLY_TO ? { reply_to: REPLY_TO } : {}),
      ...(mail.links && mail.links.unsub ? { headers: { "List-Unsubscribe": "<" + mail.links.unsub + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {})
    })
  });
  if (!r.ok) throw new Error("Resend " + r.status + ": " + (await r.text()).slice(0, 200));
}

async function runSchedule(now) {
  const prefs = await rest("/reminder_prefs?select=*&pref=neq.never&limit=1000");
  const dueNow = prefs.filter((p) => due(p, now));
  const result = { due: dueNow.length, sent: 0, skipped: 0, failed: [], replies: null };
  const [ctx, emails] = await Promise.all([loadContext(now), emailsById()]);
  for (const pref of dueNow) {
    const prof = ctx.profiles[pref.user_id];
    const to = emails[pref.user_id];
    if (!prof || prof.blocked || !to) { result.skipped++; continue; }
    const mail = buildEmail(pref.user_id, ctx, pref);
    if (!mail) { result.skipped++; await restPatch("/reminder_prefs?user_id=eq." + pref.user_id, { last_sent_at: now.toISOString() }).catch(() => {}); continue; }
    try {
      await sendMail(to, mail);
      await restPatch("/reminder_prefs?user_id=eq." + pref.user_id, { last_sent_at: now.toISOString() });
      result.sent++;
    } catch (ex) { result.failed.push(String(ex.message || ex).slice(0, 160)); }
    await sleep(600);   // Resend allows about two sends a second
  }
  try { result.replies = await runReplies(now, emails, ctx.profiles); }
  catch (ex) { result.replies = { error: String(ex.message || ex).slice(0, 200) }; }
  return result;
}

// The one-time announcement. Preview by default; {send:true} sends; {only:"username"} sends to one person as a test.
async function runAnnounce(now, opts = {}) {
  const tag = clip(opts.tag || ANNOUNCE.tag, 60);
  const only = oneLine(opts.only).toLowerCase();
  const send = opts.send === true;
  const [ctx, emails] = await Promise.all([loadContext(now), emailsById()]);
  let already = new Set();
  if (!only) already = new Set((await rest("/announcements_sent?select=user_id&tag=eq." + encodeURIComponent(tag) + "&limit=5000")).map((r) => r.user_id));
  const result = { ok: true, mode: !send ? "preview only, nothing sent" : only ? "test, sent to one person" : "send", tag, will_send: [], already_got_it: [], skipped: [], sent: 0, failed: [] };
  const people = Object.values(ctx.profiles).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  for (const prof of people) {
    const to = emails[prof.id], name = prof.display_name || prof.username;
    if (only && prof.username.toLowerCase() !== only && String(to || "").toLowerCase() !== only) continue;
    if (prof.blocked) { result.skipped.push(name + " (paused)"); continue; }
    if (!to) { result.skipped.push(name + " (no email)"); continue; }
    if (already.has(prof.id)) { result.already_got_it.push(name); continue; }
    result.will_send.push(name);
    if (!send) continue;
    try {
      await sendMail(to, buildAnnounce(prof.id, ctx));
      result.sent++;
      if (!only) await restPost("/announcements_sent", { tag, user_id: prof.id }).catch((ex) => result.failed.push(name + ": sent, but not logged (" + String(ex.message || ex).slice(0, 80) + ")"));
    } catch (ex) { result.failed.push(name + ": " + String(ex.message || ex).slice(0, 120)); }
    await sleep(600);
  }
  if (only && !result.will_send.length && !result.skipped.length) result.skipped.push("nobody matched '" + only + "'");
  return result;
}

// ---------- reply emails: friends commented on your answers ----------
const REPLY_WAIT_MIN = 10;          // wait a little so a burst of comments becomes one email
const REPLY_GAP_HOURS = 3;          // at most one reply email per person every few hours
const REPLY_QUIET = (h) => h >= 23 || h < 7;   // never between 11 PM and 7 AM in their time

function renderReplies(name, groups, links, requests = []) {
  const nComments = groups.reduce((n, g) => n + g.comments.length, 0);
  const nReact = groups.reduce((n, g) => n + g.reactions, 0);
  const who = [...new Set(groups.flatMap((g) => g.comments.map((c) => c.author_name)))];
  const names = who.length <= 2 ? who.join(" and ") : who.slice(0, 2).join(", ") + " and " + (who.length - 2) + " more";
  const special = groups.some((g) => g.tried || (g.comments || []).some((c) => c.mention));
  const only = groups.length === 1 && groups[0].comments.length === 1 ? groups[0] : null;
  const subject = !special
    ? (nComments === 1 && groups.length === 1 ? who[0] + " commented on your answer" : plural(nComments, "new comment", "new comments") + " on your answers")
    : only && only.tried ? who[0] + " tried what you posted"
    : only && only.comments[0].mention ? who[0] + " mentioned you"
    : plural(nComments, "new reply", "new replies") + " for you";
  const parts = [], text = [];
  const dateLabel = "";
  parts.push('<div style="' + S.lab + '">' + esc(names) + (special ? (only && only.tried ? " tried your pick" : " wrote to you") : " commented") + "</div>");
  text.push(subject.toUpperCase(), "");
  for (const g of groups.slice(0, 5)) {
    let inner = '<div style="' + S.ttl + '">' + esc(clip(g.title, 80)) + "</div>";
    if (g.tried) {
      const c = g.comments[0];
      inner = '<div style="' + S.meta + '">' + esc(c.author_name) + " tried this from your answer:</div>" + inner;
      text.push(c.author_name + ' tried "' + clip(g.title, 80) + '" from your answer:');
    } else if (!g.own && g.owner) {
      inner = '<div style="' + S.meta + '">On ' + esc(g.owner) + "'s answer:</div>" + inner;
      text.push("On " + g.owner + "'s answer \"" + clip(g.title, 80) + '":');
    } else text.push('On "' + clip(g.title, 80) + '":');
    for (const c of g.comments.slice(0, 6)) {
      inner += '<div style="' + S.cap + 'padding-top:6px;"><b>' + esc(c.author_name) + ":</b> " + esc(clip(c.body, 220)) + "</div>";
      text.push("  " + c.author_name + ": " + clip(c.body, 220));
    }
    if (g.comments.length > 6) { inner += '<div style="' + S.meta + '">and ' + (g.comments.length - 6) + " more</div>"; text.push("  and " + (g.comments.length - 6) + " more"); }
    if (g.reactions) { inner += '<div style="' + S.meta + 'padding-top:6px;">Also: ' + plural(g.reactions, "reaction", "reactions") + " on this answer.</div>"; text.push("  Also: " + plural(g.reactions, "reaction", "reactions")); }
    text.push("");
    parts.push('<div style="' + S.card + 'margin-top:8px;">' + inner + "</div>");
  }
  if (groups.length > 5) { parts.push('<div style="' + S.meta + 'padding-top:8px;">and comments on ' + (groups.length - 5) + " more answers</div>"); text.push("and comments on " + (groups.length - 5) + " more answers", ""); }
  if (requests.length) {
    const rn = requests.length <= 2 ? requests.join(" and ") : requests.slice(0, 2).join(", ") + " and " + (requests.length - 2) + " more";
    parts.push('<div style="' + S.card + 'margin-top:8px;"><div style="' + S.cap + '"><b>' + esc(rn) + "</b> " + (requests.length === 1 ? "wants" : "want") + ' to be your friend. <a href="' + esc(links.site + "#friends") + '">Answer</a></div></div>');
    text.push(rn + " " + (requests.length === 1 ? "wants" : "want") + " to be your friend: " + links.site + "#friends", "");
  }
  parts.push('<div style="padding-top:14px;"><a href="' + esc(links.site + "#comments") + '" style="' + S.go + '">Read and reply &rarr;</a></div>');
  text.push("Read and reply: " + links.site + "#comments");
  const foot = "You get this when friends comment on your answers, mention you, or try something you posted.<br>" +
    '<a href="' + esc(links.manage) + '" style="color:#ffffff;">Settings</a> &middot; <a href="' + esc(links.unsub) + '" style="color:#ffffff;">Stop these emails in one click</a>';
  const html = wrapEmail(parts, dateLabel, foot);
  const plain = SITE_NAME + "\n\n" + text.join("\n").trim() + "\n\n--\nSettings: " + links.manage + "\nStop these emails: " + links.unsub + "\n";
  return { subject: clip(subject, 120), html, text: plain, links };
}

// Pure planning step (also used by the checks): who gets a reply email right now, and what goes in it.
function planReplies(now, data) {
  const { profiles, posts, comments, reactions, replyRows, prefTz } = data;
  const requests = data.requests || [];
  const tried = data.tried || [];
  const cutoff = now.getTime() - REPLY_WAIT_MIN * 60e3;
  const postById = {}; for (const p of posts) postById[p.id] = p;
  const idByName = {};
  for (const pr of Object.values(profiles)) if (pr && pr.username) idByName[String(pr.username).toLowerCase()] = pr.id;
  const byOwner = {};
  const seenMention = new Set();
  for (const c of comments) {
    const p = postById[c.post_id];
    if (!p) continue;
    if (Date.parse(c.created_at) > cutoff) continue;                  // too fresh: wait for the rest of the burst
    // comments on your answer (your own replies on your own answer don't count)
    if (p.user_id && p.user_id !== c.user_id) (byOwner[p.user_id] = byOwner[p.user_id] || []).push({ ...c, post: p });
    // "@name" in a comment: that person hears about it, unless it is already on their own answer or they wrote it
    for (const m of String(c.body || "").matchAll(/(^|[^a-z0-9_])@([a-z0-9_]{3,20})/gi)) {
      const uid = idByName[m[2].toLowerCase()];
      if (!uid || uid === c.user_id || uid === p.user_id || seenMention.has(c.id + ":" + uid)) continue;
      seenMention.add(c.id + ":" + uid);
      (byOwner[uid] = byOwner[uid] || []).push({ ...c, post: p, mention: true });
    }
  }
  // "Tried it" follow-ups: the person who wrote the original answer hears about it
  for (const t of tried) {
    const o = postById[t.tried_post_id];
    if (!o || !o.user_id || o.user_id === t.user_id) continue;
    if (Date.parse(t.created_at) > cutoff) continue;
    (byOwner[o.user_id] = byOwner[o.user_id] || []).push({ id: t.id, post_id: "tried:" + t.id, user_id: t.user_id, author_name: t.author_name, body: t.caption || "", created_at: t.created_at, post: o, tried: true });
  }
  const out = [];
  for (const [uid, list] of Object.entries(byOwner)) {
    const prof = profiles[uid];
    if (!prof || prof.blocked) continue;
    const row = replyRows[uid];
    if (row && row.off) continue;
    const cursor = row && row.last_sent_at ? Date.parse(row.last_sent_at) : Date.parse(prof.created_at || 0) || 0;
    if (row && row.last_sent_at && cutoff - cursor < REPLY_GAP_HOURS * 3600e3) continue;   // emailed recently: keep them waiting
    const lp = localParts(now, prefTz[uid] || FALLBACK_TZ);
    if (REPLY_QUIET(lp.hour)) continue;
    const fresh = list.filter((c) => Date.parse(c.created_at) > cursor).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    if (!fresh.length) continue;
    const groups = {};
    for (const c of fresh) {
      const own = c.post.user_id === uid;
      const key = c.post_id + (own || c.tried ? "" : ":m");
      const owner = profiles[c.post.user_id];
      const g = (groups[key] = groups[key] || { title: c.post.title, comments: [], reactions: 0, post_id: c.post_id, own, tried: !!c.tried, owner: own ? "" : (owner && (owner.display_name || owner.username)) || "" });
      g.comments.push(c);
    }
    for (const r of reactions) {
      const g = groups[r.post_id];
      if (g && g.own && !g.tried && Date.parse(r.created_at) > cursor && Date.parse(r.created_at) <= cutoff) g.reactions++;
    }
    // Friend requests only ride along in an email that already has a comment; they never trigger one.
    const asked = requests.filter((r) => r.to_id === uid && !r.declined && Date.parse(r.created_at) > cursor && Date.parse(r.created_at) <= cutoff && profiles[r.from_id] && !profiles[r.from_id].blocked)
      .map((r) => profiles[r.from_id].display_name || profiles[r.from_id].username);
    out.push({ userId: uid, cursorTo: new Date(cutoff).toISOString(), groups: Object.values(groups), requests: asked });
  }
  return out;
}

async function runReplies(now, emails, ctxProfiles) {
  const result = { due: 0, sent: 0, failed: [] };
  const sinceIso = new Date(now.getTime() - 14 * 86400e3).toISOString();
  const comments = await rest("/comments?select=id,post_id,user_id,author_name,body,created_at&hidden=eq.false&created_at=gte." + sinceIso + "&limit=5000");
  const tried = await rest("/posts?select=id,user_id,author_name,caption,tried_post_id,created_at&hidden=eq.false&tried_post_id=not.is.null&created_at=gte." + sinceIso + "&limit=2000").catch(() => []);
  if (!comments.length && !tried.length) return result;
  const ids = [...new Set([...comments.map((c) => c.post_id), ...tried.map((t) => t.tried_post_id)])];
  const posts = [];
  for (let i = 0; i < ids.length; i += 100) posts.push(...await rest("/posts?select=id,user_id,title&hidden=eq.false&id=in.(" + ids.slice(i, i + 100).join(",") + ")"));
  const [reactions, rows, prefs, requests] = await Promise.all([
    rest("/reactions?select=post_id,created_at&created_at=gte." + sinceIso + "&limit=20000"),
    rest("/reply_mail?select=user_id,off,last_sent_at&limit=3000").catch(() => []),
    rest("/reminder_prefs?select=user_id,tz&limit=3000").catch(() => []),
    rest("/friend_requests?select=from_id,to_id,declined,created_at&declined=eq.false&created_at=gte." + sinceIso + "&limit=3000").catch(() => [])
  ]);
  const replyRows = {}; for (const r of rows) replyRows[r.user_id] = r;
  const prefTz = {}; for (const r of prefs) prefTz[r.user_id] = r.tz;
  const plan = planReplies(now, { profiles: ctxProfiles, posts, comments, reactions, replyRows, prefTz, requests, tried });
  result.due = plan.length;
  for (const item of plan) {
    const to = emails[item.userId];
    if (!to) continue;
    const links = { site: SITE + "/", manage: SITE + "/#reminders", unsub: SB + "/functions/v1/send-reminders?unsub_replies=" + item.userId + "." + await sign(item.userId) };
    try {
      await sendMail(to, renderReplies(null, item.groups, links, item.requests || []));
      await restUpsert("/reply_mail", [{ user_id: item.userId, last_sent_at: item.cursorTo }]);
      result.sent++;
    } catch (ex) { result.failed.push(String(ex.message || ex).slice(0, 160)); }
    await sleep(600);
  }
  return result;
}

// ---------- the web part ----------
const CORS = { "Access-Control-Allow-Origin": SITE, "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const lastTest = new Map();

async function handler(req) {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // one-click unsubscribe (GET from the link, POST from mail apps)
  const tok = url.searchParams.get("unsub");
  if (tok) {
    const ok = /^[0-9a-f-]{36}$/i.test(tok);
    if (ok) await restPatch("/reminder_prefs?unsub_token=eq." + tok, { pref: "never", updated_at: new Date().toISOString() }).catch(() => {});
    const page = '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed</title>' +
      '<body style="font-family:Arial,sans-serif;background:#2b7f86;margin:0;padding:40px 16px"><div style="max-width:460px;margin:0 auto;background:#c0c0c0;border:2px solid #404040;padding:20px">' +
      "<h2 style=\"margin:0 0 10px\">" + (ok ? "You're unsubscribed." : "That link didn't work.") + "</h2><p>" +
      (ok ? "No more reminder emails. You can turn them back on any time from the Email reminders page on the site." : "Open the site and use the Email reminders page instead.") +
      '</p><p><a href="' + SITE + '/">Back to ' + SITE_NAME + "</a></p></div></body>";
    return new Response(page, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  const rtok = url.searchParams.get("unsub_replies");
  if (rtok) {
    const [uid, sig] = rtok.split(".");
    const ok = /^[0-9a-f-]{36}$/i.test(uid || "") && !!CRON && !!sig && sig === await sign(uid);
    if (ok) await restUpsert("/reply_mail", [{ user_id: uid, off: true, updated_at: new Date().toISOString() }]).catch(() => {});
    const page = '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Done</title>' +
      '<body style="font-family:Arial,sans-serif;background:#2b7f86;margin:0;padding:40px 16px"><div style="max-width:460px;margin:0 auto;background:#c0c0c0;border:2px solid #404040;padding:20px">' +
      "<h2 style=\"margin:0 0 10px\">" + (ok ? "No more reply emails." : "That link didn't work.") + "</h2><p>" +
      (ok ? "You won't be emailed when friends comment. You can turn this back on from the Email reminders page on the site." : "Open the site and use the Email reminders page instead.") +
      '</p><p><a href="' + SITE + '/">Back to ' + SITE_NAME + "</a></p></div></body>";
    return new Response(page, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // the hourly schedule
  const secret = req.headers.get("x-cron-secret");
  if (secret) {
    if (!CRON || secret !== CRON) return json({ error: "no" }, 401);
    const body = await req.json().catch(() => ({}));
    try {
      if (body && body.announce) return json(await runAnnounce(new Date(), { send: body.send === true, only: body.only, tag: body.tag }));
      return json({ ok: true, ...(await runSchedule(new Date())) });
    } catch (ex) { return json({ error: String(ex.message || ex).slice(0, 300) }, 500); }
  }

  // a member asking for a test email to themselves
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!bearer) return json({ error: "Log in first." }, 401);
  try {
    const who = await fetch(SB + "/auth/v1/user", { headers: { apikey: KEY, Authorization: "Bearer " + bearer } });
    if (!who.ok) return json({ error: "Your login timed out. Log in again." }, 401);
    const user = await who.json();
    if (!user.id || !user.email) return json({ error: "Log in first." }, 401);
    const now = new Date();
    if (now.getTime() - (lastTest.get(user.id) || 0) < 30000) return json({ error: "One at a time. Try again in a moment." }, 429);
    lastTest.set(user.id, now.getTime());
    const prefs = await rest("/reminder_prefs?select=*&user_id=eq." + user.id);
    const ctx = await loadContext(now);
    if (!ctx.profiles[user.id] || ctx.profiles[user.id].blocked) return json({ error: "Not a member." }, 403);
    const pref = prefs[0] || { pref: "daily", hour: 8, tz: FALLBACK_TZ, unsub_token: "00000000-0000-0000-0000-000000000000", last_sent_at: null };
    const mail = buildEmail(user.id, ctx, pref, { force: true });
    await sendMail(user.email, mail);
    return json({ ok: true });
  } catch (ex) { return json({ error: String(ex.message || ex).slice(0, 300) }, 500); }
}

if (typeof Deno !== "undefined" && Deno.serve) Deno.serve(handler);
// (exposed so the checks that ship with the site can run the same code)
globalThis.__reminders = { planReplies, renderReplies, runReplies, sign, due, localParts, contentFor, buildEmail, render, buildAnnounce, runAnnounce, handler, runSchedule, loadContext, dayKeyOf, addDays };
